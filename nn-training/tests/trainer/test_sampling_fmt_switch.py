"""控制台「采样格式 auto | full | replay」全局开关（2026-11-20 用户）。

需求原话：面板首页「采样节点」区域放一枚三档 toggle，默认 auto；选 `full`/`replay` 时
**全局**采用该模式（网络差 ⇒ replay 省传输体积；网络好且样本不大 ⇒ full 省 PPO worker
重建语料的时间）。

两侧契约（缺一条面板就是谎报或写不出效果）：

1. **读面** `worker.config_file.global_corpus_fmt()`：读 `rl.corpus_fmt_mode`，缺省/脏值 = auto；
2. **生效面** `RoundSteps._resolve_corpus_fmt()`：全局 full/replay **压过课程请求**，
   但同机腿（`rollout_src=node` / `--export-bundle`）仍强制 full。
   ★ 2026-11-30（plan/intent-replay-corpus D5）：**intent 线不再强制 full** —— 语料形态的
   判据只剩「rollout 与 PPO 是否同一台机器」，与 per-tick 完全同源；
3. **可切换**：每轮边界重读 ⇒ 训练途中改档下一轮生效，切回 auto 恢复课程自己的值
   （`_corpus_fmt_req` 只存**课程请求**，不被全局污染）；
4. **切换锚**（plan/intent-replay-corpus §5/P2）：形态**真的变了**才往 `training_log.jsonl`
   落一行 `event=corpus_fmt_switch`（含 `it` / `from` / `to` / `why` / 血缘）——两课不重开
   ⇒ 同一本账本里必须能指出断代发生在哪一轮；没变则一行都不写（普通账本逐字节不变）。
"""

from __future__ import annotations

import json
import sys
from pathlib import Path
from types import SimpleNamespace

ROOT = Path(__file__).resolve().parents[2]
if str(ROOT) not in sys.path:
    sys.path.insert(0, str(ROOT))

import worker.config_file as file_mod
from trainer.loop_round_steps import RoundSteps


def _write_config(tmp_path, monkeypatch, body: str) -> None:
    p = tmp_path / "rl-config.json"
    p.write_text(body, encoding="utf-8")
    monkeypatch.setenv(file_mod.RL_CONFIG_ENV, str(p))


def test_global_corpus_fmt_reads_whitelist_and_defaults_to_auto(tmp_path, monkeypatch) -> None:
    """读面：缺省 auto；三个活值原样；大小写/脏值按白名单收口。"""
    # 文件都不存在 ⇒ auto（存量配置的今天行为）
    monkeypatch.setenv(file_mod.RL_CONFIG_ENV, str(tmp_path / "nope.json"))
    assert file_mod.global_corpus_fmt() == "auto"
    assert file_mod.CORPUS_FMT_MODES == ("auto", "full", "replay")

    for raw, want in [
        ("replay", "replay"),
        ("full", "full"),
        ("auto", "auto"),
        (" REPLAY ", "replay"),  # 面板/手改都可能带空白或大写
        ("bogus", "auto"),  # 脏值不猜：混用两种语料包 = take() 失配
        ("true", "auto"),
    ]:
        _write_config(
            tmp_path, monkeypatch, json.dumps({"rl": {"corpus_fmt_mode": raw}})
        )
        assert file_mod.global_corpus_fmt() == want, raw

    # rl 块不是 dict / 整份不是 dict ⇒ auto（与 read_rl_config_file 的降级同一结果）
    _write_config(tmp_path, monkeypatch, '{"rl": 3}')
    assert file_mod.global_corpus_fmt() == "auto"


class _Loop(RoundSteps):
    """`_resolve_corpus_fmt` 只需要 `self.args` + 那几个去重键（不碰 World/引擎）。

    继承而非造一个鸭子类型替身：mypy 才能真的检查那次调用（替身会被 arg-type 拒收，
    而 `cast` 会把类型检查关掉）。父类 __init__ 不跑——本函数不依赖任何父类状态。

    `jsonl_path` / `course_fp` / `corpus_fp` 是宿主的公开读数（property），这里给成普通
    属性：切换锚要往账本写一行，没有它们就只能测到「算出了什么形态」这一半。
    """

    def __init__(self, jsonl_path: Path | None = None, **args) -> None:
        self.args = SimpleNamespace(**args)
        self.jsonl_path = jsonl_path or Path("never-written.jsonl")
        self.course_fp = "cfp-test"
        self.corpus_fp = "xfp-test"


def _resolve(stub: _Loop, src: str = "local", it: int = 1) -> str:
    stub._resolve_corpus_fmt(src, it)
    return str(stub.args.corpus_fmt)


def _switches(path: Path) -> list[dict]:
    """账本里的切换锚（按落盘顺序）。文件不存在 = 一条都没有。"""
    if not path.exists():
        return []
    return [
        rec
        for rec in (json.loads(line) for line in path.read_text(encoding="utf-8").splitlines())
        if rec.get("event") == "corpus_fmt_switch"
    ]


def _append(path: Path, **rec) -> None:
    """往账本追加一条事件（造「已经有轮跑过」的历史；`iteration` 是 `trained` 的判据）。"""
    with open(path, "a", encoding="utf-8") as f:
        f.write(json.dumps(rec) + "\n")


def test_global_override_beats_course_request(tmp_path, monkeypatch) -> None:
    """生效面：全局 replay 压过课程的 full；全局 full 压过课程的 replay。"""
    _write_config(tmp_path, monkeypatch, '{"rl": {"corpus_fmt_mode": "replay"}}')
    assert _resolve(_Loop(corpus_fmt="full")) == "replay"

    _write_config(tmp_path, monkeypatch, '{"rl": {"corpus_fmt_mode": "full"}}')
    assert _resolve(_Loop(corpus_fmt="replay")) == "full"


def test_auto_keeps_course_request(tmp_path, monkeypatch) -> None:
    """auto = 听课程自己声明（今天的行为），不凭空改成 full。"""
    _write_config(tmp_path, monkeypatch, '{"rl": {"corpus_fmt_mode": "auto"}}')
    assert _resolve(_Loop(corpus_fmt="replay")) == "replay"
    assert _resolve(_Loop(corpus_fmt="full")) == "full"
    # 完全没有该键 = 与 auto 逐字节同义
    _write_config(tmp_path, monkeypatch, "{}")
    assert _resolve(_Loop(corpus_fmt="replay")) == "replay"


def test_same_machine_leg_still_forces_full(tmp_path, monkeypatch) -> None:
    """同机腿安全规则不被全局档推翻（replay 零收益且节点盘上不再有 obs）。"""
    _write_config(tmp_path, monkeypatch, '{"rl": {"corpus_fmt_mode": "replay"}}')
    assert _resolve(_Loop(corpus_fmt="replay"), src="node") == "full"
    assert _resolve(_Loop(corpus_fmt="replay", export_bundle="/tmp/b"), src="local") == "full"


# ------------------------------- 1b) intent 线放行（plan/intent-replay-corpus D5）


def test_intent_line_no_longer_forced_full(tmp_path, monkeypatch) -> None:
    """intent 不再被强制 full（D5）：判据只剩「是否同机」。

    这条用例存在的理由：旧的 intent 强制 full 是**唯一**让「控制台三档对 intent 无效」的
    一行，它删掉之后必须钉住——否则下次有人在别处补一条 `mode == "intent"` 的降级，
    面板就又开始谎报（选了 replay、manifest 却是 full）。
    """
    _write_config(tmp_path, monkeypatch, "{}")
    assert _resolve(_Loop(corpus_fmt="replay", mode="intent")) == "replay"
    assert _resolve(_Loop(corpus_fmt="full", mode="intent")) == "full"
    # 全局档对 intent 与 per-tick **同权**：压过课程请求。
    _write_config(tmp_path, monkeypatch, '{"rl": {"corpus_fmt_mode": "replay"}}')
    assert _resolve(_Loop(corpus_fmt="full", mode="intent")) == "replay"
    # 同机腿对 intent 照旧强制 full（安全规则不因语料线而松）。
    assert _resolve(_Loop(corpus_fmt="replay", mode="intent"), src="node") == "full"


def test_mid_run_switch_takes_effect_and_auto_restores_course_value(
    tmp_path, monkeypatch
) -> None:
    """训练途中切换：轮边界重读 ⇒ 下一轮换档；回 auto 恢复**课程请求**（不是上一轮结果）。"""
    stub = _Loop(tmp_path / "training_log.jsonl", corpus_fmt="replay")
    _write_config(tmp_path, monkeypatch, "{}")
    assert _resolve(stub) == "replay"  # 第 1 轮：auto，听课程

    _write_config(tmp_path, monkeypatch, '{"rl": {"corpus_fmt_mode": "full"}}')
    assert _resolve(stub, it=2) == "full"  # 第 2 轮：全局改 full（不重启就生效）

    _write_config(tmp_path, monkeypatch, '{"rl": {"corpus_fmt_mode": "auto"}}')
    # 第 3 轮：回 auto ⇒ 课程请求仍是 replay（前两轮的全局值没有污染它）。这里只看
    # `corpus_fmt` 这个公开读面：它就是下游四处唯一读的东西。
    assert _resolve(stub, it=3) == "replay"

    # 再切 full 仍能压过课程（可重入，不是一次性开关）
    _write_config(tmp_path, monkeypatch, '{"rl": {"corpus_fmt_mode": "full"}}')
    assert _resolve(stub, it=4) == "full"

    # 四轮里形态只变了三次（replay→full→replay→full），每次都落了一行锚：
    # 第 1 轮是新纪元（不写），第 2/3/4 轮各一条。
    anchors = _switches(tmp_path / "training_log.jsonl")
    assert [(a["iter"], a["from"], a["to"], a["why"]) for a in anchors] == [
        (2, "replay", "full", "global"),
        (3, "full", "replay", "course"),
        (4, "replay", "full", "global"),
    ]


# ------------------------------------- 2) 切换锚（plan/intent-replay-corpus §5/P2）


def test_switch_anchor_is_written_only_when_the_format_really_changes(
    tmp_path, monkeypatch
) -> None:
    """没变就一行都不写（普通轮的账本必须逐字节不受影响）。"""
    log_path = tmp_path / "training_log.jsonl"
    stub = _Loop(log_path, corpus_fmt="replay")
    _write_config(tmp_path, monkeypatch, "{}")
    for it in range(1, 6):
        assert _resolve(stub, it=it) == "replay"
    assert not log_path.exists()  # 五轮同形 ⇒ 一行都没落


def test_switch_anchor_carries_lineage_and_reason(tmp_path, monkeypatch) -> None:
    """锚点带语料血缘（切换前后应相同）+ 成因枚举；`payload_sha` 不在边界上（见 docstring）。"""
    log_path = tmp_path / "training_log.jsonl"
    stub = _Loop(log_path, corpus_fmt="full", mode="intent")
    _write_config(tmp_path, monkeypatch, '{"rl": {"corpus_fmt_mode": "replay"}}')
    assert _resolve(stub, it=1) == "replay"
    assert not log_path.exists()  # 开课首轮：新纪元，没有「上一轮」

    _write_config(tmp_path, monkeypatch, '{"rl": {"corpus_fmt_mode": "auto"}}')
    assert _resolve(stub, it=2) == "full"
    (anchor,) = _switches(log_path)
    assert anchor["iter"] == 2
    assert (anchor["from"], anchor["to"], anchor["why"]) == ("replay", "full", "course")
    assert anchor["mode"] == "intent"
    assert anchor["collect"] == "local"
    assert anchor["course_fp"] == "cfp-test" and anchor["corpus_fp"] == "xfp-test"
    # 字段集钉死：`payload_sha` **不在**这里（边界上它还不存在，见 `write_corpus_fmt_switch`
    # 的 docstring）；哪天有人顺手塞进来，这条会红。
    assert set(anchor) == {
        "event",
        "iter",
        "time",
        "from",
        "to",
        "why",
        "mode",
        "collect",
        "course_fp",
        "corpus_fp",
    }


def test_restart_with_existing_ledger_recovers_previous_format(tmp_path, monkeypatch) -> None:
    """跨重启：内存里没有「上一轮」，从账本尾部回读（否则「重启即切换」这一行永远不落）。

    这正是本 plan 的现场形态：两课 ABORT 在 it194/195，重启时换成 replay。
    """
    log_path = tmp_path / "training_log.jsonl"
    _write_config(tmp_path, monkeypatch, '{"rl": {"corpus_fmt_mode": "replay"}}')
    # 上一个进程：it1 起就是 replay，it3 切到 full 后跑到 it9
    old = _Loop(log_path, corpus_fmt="replay")
    assert _resolve(old, it=1) == "replay"
    _append(log_path, event="iteration", iter=1, winRate=0.5)
    _write_config(tmp_path, monkeypatch, '{"rl": {"corpus_fmt_mode": "full"}}')
    assert _resolve(old, it=3) == "full"
    _append(log_path, event="iteration", iter=3, winRate=0.5)
    assert _resolve(old, it=9) == "full"

    # 新进程（it10）：全局改回 replay ⇒ 必须记一条 from=full
    _write_config(tmp_path, monkeypatch, '{"rl": {"corpus_fmt_mode": "replay"}}')
    fresh = _Loop(log_path, corpus_fmt="replay")
    assert _resolve(fresh, it=10) == "replay"
    anchors = _switches(log_path)
    assert (anchors[-1]["iter"], anchors[-1]["from"], anchors[-1]["to"]) == (10, "full", "replay")

    # 新进程但形态没变（全局 auto + 课程 replay，而账本末次就是 replay）⇒ 不写
    n = len(anchors)
    _write_config(tmp_path, monkeypatch, "{}")
    assert _resolve(_Loop(log_path, corpus_fmt="replay"), it=11) == "replay"
    assert len(_switches(log_path)) == n


def test_restart_on_old_ledger_writes_unknown_from(tmp_path, monkeypatch) -> None:
    """旧账本里一条锚都没有（本 plan 上线前跑的）⇒ `from: null`：不知道，不猜。

    为什么宁可不猜：`run_start.args.corpus_fmt` 记的是**启动请求**，历史上被同机降级/全局档
    改写过；拿它冒充「上一轮实际用的形态」会在最需要锚点的那一次静默漏记。
    """
    log_path = tmp_path / "training_log.jsonl"
    log_path.write_text(
        json.dumps({"event": "run_start", "args": {"corpus_fmt": "replay"}}) + "\n"
        + json.dumps({"event": "iteration", "iter": 194, "winRate": 0.5}) + "\n",
        encoding="utf-8",
    )
    _write_config(tmp_path, monkeypatch, '{"rl": {"corpus_fmt_mode": "replay"}}')
    assert _resolve(_Loop(log_path, corpus_fmt="full", mode="intent"), it=195) == "replay"
    (anchor,) = _switches(log_path)
    assert (anchor["iter"], anchor["from"], anchor["to"]) == (195, None, "replay")
    assert anchor["why"] == "global"


def test_scan_corpus_fmt_reads_tail_and_ignores_junk(tmp_path) -> None:
    """回读面：半截行/坏行跳过；无锚点 = 不知道；值不在白名单 = 不知道（不猜）。"""
    from worker.events import scan_corpus_fmt

    p = tmp_path / "training_log.jsonl"
    p.write_text(
        json.dumps({"event": "run_start", "args": {"corpus_fmt": "full"}}) + "\n",
        encoding="utf-8",
    )
    # 只认锚点，不认 run_start 的请求值；而且账本里一轮都没跑过 ⇒ trained=False
    assert scan_corpus_fmt(p) == scan_corpus_fmt(tmp_path / "missing.jsonl")
    assert scan_corpus_fmt(p).fmt is None and not scan_corpus_fmt(p).trained

    with open(p, "a", encoding="utf-8") as f:
        f.write(json.dumps({"event": "iteration", "iter": 1}) + "\n")
        f.write(json.dumps({"event": "corpus_fmt_switch", "iter": 2, "to": "replay"}) + "\n")
        f.write("{半截行\n")  # 本轮正在写的那一行
    st = scan_corpus_fmt(p)
    # 半截行不等于「最后一条」，要跳过而不是放弃
    assert (st.fmt, st.trained) == ("replay", True)

    with open(p, "a", encoding="utf-8") as f:
        f.write(json.dumps({"event": "corpus_fmt_switch", "iter": 3, "to": "bogus"}) + "\n")
    assert scan_corpus_fmt(p).fmt is None  # 脏值不猜（混两种语料包 = take() 失配）
