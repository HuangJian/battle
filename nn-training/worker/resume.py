"""断点续跑：磁盘 shard 对账 + training_log.jsonl 锚点回读。"""

from __future__ import annotations

import fnmatch
import json
import os
from collections.abc import Mapping, Sequence
from dataclasses import dataclass
from pathlib import Path

from common.log import log

# 判据同源（plan/accident.plan.md §2/A，2026-09-21）：本地对账用**和云端装载/发布同一把尺子**
# ——`common.protocol.d14_corpus_match`。方向安全：protocol 是底层模块，不 import 任何业务层模块（`trainer/*` / `biz/*`）。
from common.protocol import d14_corpus_match

MANIFEST_NAME = "manifest.json"
#: shard 目录名（一局一目录，`common.distribution.write_shard` / TS 导出器同形）。
SHARD_DIR_GLOB = "rl_s*_seed*"
#: 轮级分关 est 账（零落盘删 shard 目录**之前**写，2026-10-28）。
#: 形态 = `{"3": {"games": 12, "samples": 34567}, ...}`（stage 为字符串键：JSON 没有 int 键）。
#: 为什么需要它：`trailing_stage_samples_per_game` 原来靠扫 shard 的 manifest —— 零落盘轮的
#: 目录在 `step_record_iteration` 之后就被删了，没有这份账 `est_agg=latest` 会静默退回全局
#: est（分关分配退化）。轮级账只有一份、删前统算（含 local 腿），读时**取代**扫盘。
STAGE_EST_NAME = "stage_est.json"


def state_init_enabled(args) -> bool:
    """课程是否开了起始分布（`state_init`）——shard 侧护栏的**唯一**判据来源。

    为什么由 `args` 派生，而不是在扫描器里从产物猜：扫描器手里只有**产物**（manifest 里有没有
    `initTick`），而「这一轮该不该有」是课程声明的事实（P2 把课程块映射成 `args.state_init`）。
    两者不一致就是静默失效——老节点忽略 `--init-snapshot`、派发漏接、手工拼 argv 绕过
    `build_rollout_cmd`——于是同一份 traj 目录里躺着两种起始分布的局，账本却按一种记。

    与 AGENTS §2.2（No Hidden State）：只读 `args`，不缓存、不置位。
    """
    return getattr(args, "state_init", None) is not None


def shard_state_init_ok(mm: dict, state_init: bool) -> bool:
    """shard manifest 的起始分布血缘是否与本次运行一致（False ⇒ 该 shard 不计入）。

    `state_init=True` 要求 manifest 带 **`initTick`**（正整数；P1 只在真注入了快照时才写，
    additive-only ⇒ 老 shard 天然缺该键）。反向（课程关了 state_init 却收到带 `initTick` 的
    shard）**不拒**：那一份是本课程的更严版本（中段起跑），且 D14 已按「起始分布进语料身份」
    （`config.corpus_identity_fp`）把它挡在混训之外——这里只补「同一身份下被静默降级」那个洞。
    """
    if not state_init:
        return True  # 默认 False = 逐字节旧行为（无该键、无该检查）
    tick = mm.get("initTick")
    return isinstance(tick, int) and tick > 0


def walk_shard_dirs(root: Path, *, with_manifest: bool = False) -> list[Path]:
    """递归列出 root 下全部 `rl_s*_seed*` shard 目录（with_manifest：只列含 manifest.json 的）。

    **必须容忍「遍历中途目录被删」**（2026-09-20 门禁事故）：dup-settle 输家退场由
    dispatch 结算线程执行（`rmtree` 它自己的 shard 目录），与本函数**同轮并发**——
    `Path.rglob` 遍历到某一层时 `scandir` 抛 FileNotFoundError，而该异常发生在
    **for 语句的迭代**里（pathlib._select_from），循环体内的 try 挡不住 ⇒ 整轮红：

        trainer/dispatch.py:1121 in run → resumed_manifests 调用点
        biz/resume.py:248 in resumed_manifests → traj_dir.rglob("rl_s*_seed*/manifest.json")
        pathlib.py:440 in _select_from → scandir(parent_path)
        FileNotFoundError: [Errno 2] No such file or directory: '…/i9/dist/fake/rl_s0_seed111'

    （症状是「No such file or directory + 一个**目录**路径」，因为抛点在 scandir 而非文件读。）

    `os.walk` 的契约天然免疫：scandir 失败按 onerror=None 静默跳过该层，遍历期被删的目录
    自然消失，其余 shard 照常对账——而「少一份已退役的副本」正是期望语义（输家副本本就
    不该进语料/报告）。followlinks=True 与 rglob 对齐（pathlib 用 entry.is_dir()，跟目录软链）。

    口径与旧 rglob 一致：任意深度、目录名匹配 `rl_s*_seed*`、manifest 必须是该目录的直接
    子文件；返回顺序 = os.walk 的目录遍历序（调用方各自需要时再 sort）。
    """
    out: list[Path] = []
    for dirpath, _dirnames, filenames in os.walk(root, followlinks=True):
        if not fnmatch.fnmatch(os.path.basename(dirpath), SHARD_DIR_GLOB):
            continue
        if with_manifest and MANIFEST_NAME not in filenames:
            continue
        out.append(Path(dirpath))
    return out


# P2-2（2026-09-02）：completed_pairs 的目录签名缓存。run_rl 的轮询热路径每 2 秒调一次
# completed_pairs——旧实现每次都 rglob 全树 + 逐个 JSON 解析（140 局 ≈ 25 万次
# 文件读）。目录签名 = 全部 rl_s*_seed* 目录的 (相对路径, mtime) 元组：新增 shard
# 目录、或 shard 内写完 manifest（目录 mtime 更新）都会改变签名 → 缓存失效重扫；
# 签名未变时零 IO 直接复用。mtime 秒级精度足够（轮询间隔 2s）。
#: 缓存条目上限（满了整表清空，见 `ScanCache.put`）。
SCAN_CACHE_MAX = 512


class ScanCache:
    """目录签名缓存（P0-5，2026-11-21 从模块级 dict 收成对象）。

    **失效时机只有两条**，都写在这里而不是散在调用点：

    1. **签名变了**：key 里就带着 `dir_signature()`（每个 shard 目录的 `(相对路径, mtime)`），
       新增 shard / shard 写完 manifest 都改签名 ⇒ 自然落到新 key、重扫一遍。旧条目留着不碍事
       （同一目录的旧签名不会再被问到，除非把 shard 删了把 mtime 改回去——那已经是另一个场景）。
    2. **条目满了**（`>= SCAN_CACHE_MAX`）：**整表清空**，不是 LRU。这是原实现的语义，也是
       本模块的取舍：命中率只由「最近 2 秒里问过的同一组 key」决定，淘汰策略越简单越可预测；
       而且整表清空的代价 = 下一次重扫一遍目录（毫秒级），不值得为它引入 LRU 状态。

    **线程语义**：不加锁。读者只 `get`、写者只 `put`（dict 单次读/写在 CPython 下原子），
    两条线程同时 `put` 同一 key 的结果也等价（值相同）。

    **用例隔离**：自建 `ScanCache()` 即可；全局那份走 `scan_cache()`。
    """

    def __init__(self, max_entries: int = SCAN_CACHE_MAX) -> None:
        self._entries: dict[tuple, list[tuple[tuple[int, int], Path]]] = {}
        self._max = max(1, int(max_entries))

    def lookup(self, key: tuple) -> list[tuple[tuple[int, int], Path]] | None:
        """命中就返回那份结果（`None` = 没缓存过）。

        名字刻意不叫 `get`：这是**记忆化查询**（key 里含着目录签名，命中就意味着「磁盘这 2 秒
        没变」），不是映射取值。
        """
        return self._entries.get(key)

    def remember(self, key: tuple, value: list[tuple[tuple[int, int], Path]]) -> None:
        """记一条；满了先整表清空（见类头「失效时机」第 2 条）。"""
        if len(self._entries) >= self._max:
            self._entries.clear()
        self._entries[key] = value

    def forget_all(self) -> None:
        """整个清掉（用例 / 强制重扫）。"""
        self._entries.clear()

    def __len__(self) -> int:
        return len(self._entries)


#: 进程级那份缓存（生产唯一使用者 = `completed_pairs`）。要隔离的用例自建 `ScanCache()`。
_SCAN = ScanCache()


def scan_cache() -> ScanCache:
    """默认缓存（观测/用例读面；写者只有 `completed_pairs`）。"""
    return _SCAN


def dir_signature(traj_dir: Path) -> tuple:
    """traj_dir 下全部 shard 目录的 (相对路径, mtime)——检测新增/完成的 shard。

    走 walk_shard_dirs（并发删除安全，见其 docstring）：旧 rglob 在输家退场与轮询并发时
    会在迭代里抛 FileNotFoundError，整轮红。
    """
    sig = []
    for p in walk_shard_dirs(traj_dir):
        try:
            sig.append((str(p.relative_to(traj_dir)), p.stat().st_mtime))
        except OSError:
            continue
    return tuple(sorted(sig))


def completed_pairs(
    traj_dir: Path,
    wver: str,
    extra_wver: str | None = None,
    course_fp: str | None = None,
    corpus_fp: str | None = None,
    state_init: bool = False,
) -> set[tuple[int, int]]:
    """扫描 traj_dir 已完整落盘且 manifest.wver∈{wver, extra_wver} 的 (stage,seed)——rollout 断点。

    extra_wver：双缓冲预采快照的 wver（θ_{N,e3}）。下一轮对账时当前 args.out 已是
    θ_N（PPO 末写好），而预采首波 shard 的 wver = 快照指纹——必须双白名单，否则
    首波被当"未完成"重新派发/清场，预采白做。

    course_fp / corpus_fp（D14）：两把尺子的分工见 `scan_traj_shards`。两者都 None
    = 不过滤（旧行为逐字节不变）。

    完整 shard 判定：write_shard 先写 12 npy 后写 manifest；存在 manifest.json ⇒ 目录完整。
    仅在 manifest 显式回显 stage/seed（agent 打包时回填）后才算数，否则不计入 done。

    state_init（`plan/x20-state-init.plan.md` P3.5）：课程开了起始分布时，缺 `initTick` 的
    shard **不算 done**（否则会把标准开局的局当成已完成，静默少采一整批中段局）。
    """
    return {
        p
        for p, _m in scan_traj_shards(
            traj_dir, wver, extra_wver, course_fp, corpus_fp, state_init=state_init
        )
    }


def scan_traj_shards(
    traj_dir: Path,
    wver: str,
    extra_wver: str | None = None,
    course_fp: str | None = None,
    corpus_fp: str | None = None,
    state_init: bool = False,
) -> list[tuple[tuple[int, int], Path]]:
    """扫描 traj_dir 内 manifest.wver∈{wver, extra_wver} 的完整 shard，产出 (pair, dir)。
    dir = shard 目录（含 manifest.json），stream 用它把在盘的预采首波 shard 注入训练。

    **D14 血缘判据（§2/A，2026-09-21）**：调 `common.protocol.d14_corpus_match`——
    与云端装载 + 发布打包**同一个函数**。两把尺子分工：
      * `course_fp` = 课程**文件字节** sha256（“这份配置长什么样”）；
      * `corpus_fp` = 语料**语义**身份（env+reward 解析值哈希，“一个样本是什么”）。
    双侧都有 corpus_fp ⇒ 比 corpus_fp；任一侧缺（legacy shard / 非课程运行）⇒ 回退文件字节。

    为什么要这一修（旧行为不对）：这里以前只比 `course_fp` 文件字节，而远端/hub 早在
    2026-09-13 就改成语义优先了——于是**本地**一改课程里任何预算/路径/注释（文件字节变、
    语义不变）就把自己历史的 shard 全判成异血缘 ⇒ 全量重采（白烧一轮采集，云端其实照收）。
    这就是「同一个 D14 有两份实现」的代价；现在本地也走 d14_corpus_match，判据只剩一处。

    起始分布护栏（P3.5）：`state_init=True` 时缺 `initTick` 的 shard 不进结果 + **响亮记一行**
    （这类失效的症状是「任务全军覆没、语料却没少」——不记一行就只能等到判决段对不上账）。

    目录签名缓存（P2-2）：签名未变（无新 shard / 无 shard 内容更新）时零 IO 复用。
    `state_init` 进缓存 key：同一目录在两种口径下结果不同，不能互相命中。
    """
    if not traj_dir.exists():
        return []
    sig = dir_signature(traj_dir)
    key = (str(traj_dir), wver, extra_wver, course_fp, corpus_fp, state_init, sig)
    cached = _SCAN.lookup(key)
    if cached is not None:
        return cached
    res: list[tuple[tuple[int, int], Path]] = []
    dropped: list[Path] = []
    for d in walk_shard_dirs(traj_dir, with_manifest=True):
        m = d / MANIFEST_NAME
        try:
            mm = json.loads(m.read_text(encoding="utf-8"))
        except (OSError, ValueError):
            continue
        st, sd = mm.get("stage"), mm.get("seed")
        wv = mm.get("wver")
        if (wv != wver and wv != extra_wver) or not isinstance(st, int) or not isinstance(sd, int):
            continue
        if (course_fp or corpus_fp) and not d14_corpus_match(
            str(course_fp or ""), str(corpus_fp or ""), mm
        ):
            continue  # D14：跨语料不参与对账（判据同源，见 docstring）
        if not shard_state_init_ok(mm, state_init):
            dropped.append(d)
            continue
        res.append(((int(st), int(sd)), d))
    if dropped:
        log(
            f"[resume] state_init: 剔除 {len(dropped)} 个缺 initTick 的 shard（标准开局产物，"
            f"不是本轮的起始分布；首例 {dropped[0]}）——不回退成标准开局，去补采"
        )
    _SCAN.remember(key, res)
    return res


#: 零落盘回传 shard 的占位「节点」目录名（**永不创建**）：只承载 `.name`，让发布端
#: （`iter_shard_dirs` / `_pack_segmented` / `data_fp`）用与磁盘腿**同一个名字键**取内存账。
MEM_SHARD_NODE = "@mem"


@dataclass(frozen=True, kw_only=True)
class ShardMergeSpec:
    """`merge_memory_shards` 的唯一入参（2026-11-23，P0-3 批 K）。

    坏点：`cands`（`name → [Path]`，发布端已收集的）与 `mem`（`name → manifest`，回传的
    内存账）是两个**同型外层**的字典，却排在相邻位置口上 —— 互换不抛（都是 `dict[str, …]`），
    只会让「同名以盘上为准」反着生效：回传的整份账被当成已收集，于是本轮一个 shard 都不补。
    `counters` 与 `mver_bad` 则是两个「原地累加的账」，也要按名字写。
    """

    #: 本轮 job 的 `it{it}` 目录（占位路径的父目录，名称键从这里来）。
    it_dir: Path
    #: 发布端已收集的 shard：`name → [path]`（本函数往里面**追加**，同名以盘上为准）。
    cands: dict[str, list[Path]]
    #: 回传的内存账：`name → manifest`（零落盘 | 2026-10-28）。
    mem: Mapping[str, dict]
    #: 发布端已有的 `(skipped, skipped_init, skipped_mver, first_init, first_mver)`。
    counters: tuple[int, int, int, str, str]
    #: 行宽漂移的逐版本计数（**原地**累加）。
    mver_bad: dict[int | None, int]
    course_fp: str = ""
    corpus_fp: str = ""
    state_init: bool = False
    metrics_version: int | None = None


def merge_memory_shards(ask: ShardMergeSpec) -> tuple[int, int, int, str, str]:
    """把内存账 `mem`（`name → manifest`）并入发布端的 `cands`（`name → [path]`）。

    零落盘（2026-10-28）：dispatch 腿回传的 shard **不在盘上** —— 占位路径只提供 `.name`
    （`_pack_segmented` 按名从 `presegmented` 取段、`data_fp` / 配额裁剪按 `mem[name]` 取
    元数据），目录本身不存在也不该存在。过滤口径与 `iter_shard_dirs` 的磁盘腿逐条同源
    （D14 / state_init / metrics 版本），同名以盘上为准。

    `counters` = 发布端已有的 `(skipped, skipped_init, skipped_mver, first_init, first_mver)`，
    返回**并进之后**的同形元组；`mver_bad` 原地累加（行宽漂移的逐版本点名要用）。

    ⚠ 为什么住本模块而不是 `remote/`：本模块是 L0（`worker.resume` 在 DAG 账本里 L0），
    `remote.hub_client`(L1) 已经在它上面 ⇒ 不新增边、不改层号；放 `remote/` 会逼 hub_client
    升到 L2 并连坐一串（`tests/test_remote_dag.py` 当场红）。
    """
    it_dir = ask.it_dir
    cands = ask.cands
    mem = ask.mem
    counters = ask.counters
    mver_bad = ask.mver_bad
    course_fp = ask.course_fp
    corpus_fp = ask.corpus_fp
    state_init = ask.state_init
    metrics_version = ask.metrics_version
    skipped, skipped_init, skipped_mver, first_init, first_mver = counters
    # 首 3 例点名（与磁盘腿 `shard_lineage_ok` 同口径）：零落盘整轮被剔时，只给一个计数
    # 没法判断是「节点没传 course_fp」还是「课程改过血缘」——2026-11-28 hier-option-3
    # 现场只能靠重启二分。
    mem_logged = 0
    for name, mm in sorted(mem.items()):
        if name in cands:
            continue
        if (course_fp or corpus_fp) and not d14_corpus_match(course_fp, corpus_fp, mm):
            skipped += 1
            if mem_logged < 3:
                mem_logged += 1
                log(
                    f"[publish] D14 mem: 剔除 {name}（shard 血缘 "
                    f"{str(mm.get('course_fp'))[:12]}…/{str(mm.get('corpus_fp') or '-')[:12]}… != "
                    f"job {course_fp[:12]}…/{corpus_fp[:12] or '-'}…）"
                )
            continue
        if state_init and not shard_state_init_ok(mm, True):
            skipped_init += 1
            first_init = first_init or name
            continue
        if metrics_version is not None:
            raw = mm.get("metrics_version")
            got = raw if isinstance(raw, int) else None
            if got != metrics_version:
                skipped_mver += 1
                first_mver = first_mver or name
                mver_bad[got] = mver_bad.get(got, 0) + 1
                continue
        cands[name] = [it_dir / "dist" / MEM_SHARD_NODE / name]
    return skipped, skipped_init, skipped_mver, first_init, first_mver


def settled_stage_totals(
    traj_dir: Path,
    wver: str,
    extra_wver: str | None = None,
    course_fp: str | None = None,
    corpus_fp: str | None = None,
    state_init: bool = False,
    mem: Mapping[str, dict] | None = None,
) -> dict[int, tuple[int, int]]:
    """stage → (games, transitions)：已结算 shard 的局数与 `nSamples` 之和。

    动态采集配额（plan/dynamic-rollout-volume §2.2.2）的**唯一**账本口径：只数已结算
    （manifest 落盘）的 shard。掉局零样本 ⇒ transitions 不涨（天然触发补采，这是特性），
    但它仍占一个派发名额（games 计入硬顶——硬顶管「派了多少局」，不是「落了多少样本」）。

    复用 `scan_traj_shards` 的目录签名缓存 ⇒ 补波循环内反复调用零额外扫描（只有每个
    shard 一份小的 manifest.json 读，且仅补波时发生）。

    transitions 字段**两种落盘 schema 都要认**（`common.distribution.write_shard` 原样写 agent
    返回的 manifest，所以盘上两种都可能有）：单局 schema `nSamples`（TS exporter
    `export-rl-rollout.ts` 生产的正规形）与远端/队列 path 的聚合单局 schema
    `totalSamples`（一局一份 shard ⇒ 它就是这局的 transitions）。只认前者会让后者
    的关永远“零样本” ⇒ 补波永不达标（白烧到波次上限）。
    """
    out: dict[int, tuple[int, int]] = {}
    seen: set[str] = set()
    for (stage, _seed), d in scan_traj_shards(
        traj_dir, wver, extra_wver, course_fp, corpus_fp, state_init=state_init
    ):
        seen.add(d.name)
        try:
            mm = json.loads((d / "manifest.json").read_text(encoding="utf-8"))
        except (OSError, ValueError):
            continue
        n = mm.get("nSamples")
        if not isinstance(n, int):
            n = mm.get("totalSamples")
        games, trans = out.get(stage, (0, 0))
        out[stage] = (games + 1, trans + (int(n) if isinstance(n, int) else 0))
    # ★ 零落盘（2026-10-28）：dispatch 腿回传的 shard 不在盘上 —— `mem`（name → manifest）
    #   是它们的账。过滤口径与 `scan_traj_shards` 逐条同源（wver / D14 / state_init），
    #   同名（盘上已有）以盘上那份为准（避免重复计数）。
    if mem:
        ok_wver = {str(wver)} | ({str(extra_wver)} if extra_wver else set())
        for name, mm in mem.items():
            if name in seen:
                continue
            if wver and str(mm.get("wver", "")) not in ok_wver:
                continue
            if (course_fp or corpus_fp) and not d14_corpus_match(
                str(course_fp or ""), str(corpus_fp or ""), mm
            ):
                continue
            if state_init and not shard_state_init_ok(mm, True):
                continue
            st = mm.get("stage")
            if not isinstance(st, int):
                continue
            n_samples: object = mm.get("nSamples")
            if not isinstance(n_samples, int):
                n_samples = mm.get("totalSamples")
            games, trans = out.get(int(st), (0, 0))
            out[int(st)] = (
                games + 1,
                trans + (int(n_samples) if isinstance(n_samples, int) else 0),
            )
    return out


def trailing_samples_per_game(jsonl_path: Path, window: int = 5, fallback: int = 0) -> int:
    """最近 `window` 轮 iteration 的局均 **samples**（Σsamples / Σgames）——动态采集的 est。

    ★ 量纲（2026-09-15 T9）：读 jsonl 的 **`samples`**（= `report.totalSamples` = 已结算
    shard 的 `nSamples` 之和），**绝不读 `ticks`**。两者差 K 倍（x3 实测 samples/ticks
    ≈ 0.1007）；读 ticks 会让「首轮按声明值采对、第二轮起采量偏离 10×」——与旧键名
    `est_ticks_per_game` 是同一条 bug 的两半（见 biz/volume_waves.py 文件头量纲节）。

    决策可 replay 的基础（plan §2.3.1）：est 是 jsonl 历史的**纯函数**（同一份 jsonl
    ⇒ 同一 est），重启后重算一致，不靠 WAL 重放。games 口径 = Σ outcomes（掉局也
    占一局——它确实花了墙钟）；无可用历史 → `fallback`（调用方给的兜底估计）；
    两者都缺 → **`0` = 无估计**，绝不静默拿一个假值去反解局数。

    ★ 2026-10-12（plan/rollout-estfree-worksteal §4.1）：est 已从**课程/CLI 面退场**，
    只剩「盘上历史派生量」这一个身份 ⇒ 首轮无历史是**正常状态**，不再是错误：返回
    `0`，调用方必须显式走「不猜」档（满铺 / 初批每关 1 局），不许拿 0 去当分母。
    """
    rows: list[tuple[int, int]] = []  # (games, samples)
    try:
        with open(jsonl_path, encoding="utf-8") as f:
            for line in f:
                line = line.strip()
                if not line:
                    continue
                try:
                    e = json.loads(line)
                except ValueError:
                    continue
                if e.get("event") != "iteration":
                    continue
                # 2026-11-10：全量 report 含 greedy 局（timeout 局可达 600 trans），
                # 直接拿它算 est 会抬高局均 ⇒ 下轮首波少派局（欠采）。gq 课在
                # iteration 行额外写 sampling_samples/games（采样口径），优先用它们；
                # 老账本无这两个键 ⇒ 原路径逐字节不变。
                ss = e.get("sampling_samples")
                sg = e.get("sampling_games")
                if isinstance(ss, int) and isinstance(sg, int) and sg > 0 and ss > 0:
                    rows.append((sg, ss))
                    continue
                # 量纲红线：samples（不是 ticks）。旧行无 samples 键则跳过（不用 ticks 顶）。
                samples = e.get("samples")
                outs = e.get("outcomes")
                if not isinstance(samples, int) or not isinstance(outs, dict):
                    continue
                games = sum(v for v in outs.values() if isinstance(v, int))
                if games > 0 and samples > 0:
                    rows.append((games, samples))
    except OSError:
        rows = []
    last = rows[-window:] if window > 0 else []
    total_games = sum(g for g, _ in last)
    total_samples = sum(s for _, s in last)
    if total_games > 0 and total_samples > 0:
        return max(1, round(total_samples / total_games))
    if fallback > 0:
        return int(fallback)
    # 无历史 ⇒ **无估计**（0）：调用方走「不猜」档（plan/rollout-estfree-worksteal §4.1）。
    return 0


def _iter_no_of(path: Path) -> int:
    """`it17` → 17（解析不出来 ⇒ -1，排到最旧）。轮号是唯一稳定键；mtime 只做同号兜底。"""
    name = path.name
    try:
        return int(name[2:]) if name.startswith("it") else -1
    except ValueError:
        return -1


def _stage_est_rows(it_dir: Path) -> dict[int, tuple[int, int]] | None:
    """读 `it<N>/stage_est.json` → `{stage: (games, samples)}`。

    不存在 / 坏 / 不是字典 ⇒ `None`（**退回扫 shard 目录**：老轮次与 local 腿仍走原路）。
    存在但某行坏 ⇒ 只丢那一行（其余关照用），不整体回退 —— 否则一行脏数据会让整轮
    `est_agg=latest` 退回全局 est。
    """
    try:
        doc = json.loads((it_dir / STAGE_EST_NAME).read_text(encoding="utf-8"))
    except (OSError, ValueError):
        return None
    if not isinstance(doc, dict):
        return None
    out: dict[int, tuple[int, int]] = {}
    for key, row in doc.items():
        try:
            st = int(key)
        except (TypeError, ValueError):
            continue
        if not isinstance(row, dict):
            continue
        g, s = row.get("games"), row.get("samples")
        if isinstance(g, int) and isinstance(s, int) and g > 0 and s > 0:
            out[st] = (int(g), int(s))
    return out


def trailing_stage_samples_per_game(
    traj_root: Path,
    stages: Sequence[int],
    *,
    window_iters: int = 3,
    fallback: int = 1,
    agg: str = "pooled",
    exclude_it: int | None = None,
) -> dict[int, int]:
    """近几轮盘上 shard 的 **分关** 局均 nSamples（连续配额 est_s）。

    扫 `traj_root/it*` 下最近 `window_iters` 个仍有 manifest 的轮目录，
    对每个 stage 聚合 `ΣnSamples/Σgames`；无数据的关回退 `fallback`（通常=全局 est）。

    `agg`（2026-10-21，plan/rollout-corpus-supply §3.1 A0-b）：
      * `"pooled"`（缺省，旧口径）= 窗口内**池化**求和（`Σsamples/Σgames`）——
        局长在变短时**结构性偏高**（窗口里混着更早的长局）；
      * `"latest"` = **只取最近一轮**。路线（it62→it63）显示 est 的主成分是
        **逐轮跳变**（±40%）而不是单调高估，所以「取 min」会把跳变放大到最保守一侧，
        而「取最近一轮」跟得上趋势。
        ★ 2026-10-21 修正（plan 评审 P0）：**「最近一轮」= 最近一个真有 shard 的轮**，
        不是「mtime 最新的目录」。训练循环在开跑前就把 `traj_root/it{N}` mkdir 出来
        （`trainer/loop_round_steps.step_prepare_iter`），所以「最新目录」在**每轮首批**
        恒等于「正在跑的那一轮的空目录」⇒ 旧实现每次都回退 `fallback`（全局单值），
        把 `rollout-stage-balance` 的分关估计静默抹平。

    `exclude_it`（2026-10-21，同一条 P0）：**调用方知道「正在跑哪一轮」时必须传**
    （trainer 传当前 `it`），否则刚 mkdir 的空目录/半轮 shard 会被当成"历史"。
    传了就按「已完成轮」取窗口——`agg="latest"` 于是拿到**上一轮的分关值**，
    而不是一个全关相同的 fallback。

    `fallback ≤ 0` 合法（= **无估计**）：该关返回 `0`，调用方按「不猜」档处理
    （plan/rollout-estfree-worksteal §4.1）——**不许**在这里把它抬成 1（那会反解出巨大批）。
    量纲与 `settled_stage_totals` 同：只认 nSamples/totalSamples，不读 ticks。
    """
    if agg not in ("pooled", "latest"):
        raise ValueError(f"agg 只接受 'pooled' / 'latest'，得到 {agg!r}")
    from collections import defaultdict

    stage_set = {int(s) for s in stages}
    # stat 也要挡并发删除：轮目录/其子目录可能正被清场线程删除（与 walk 同一类竞态，
    # 2026-09-20）。取不到 mtime 的候选直接跳过（该轮正在消失，不该进窗口）。
    it_cands: list[tuple[float, Path]] = []
    for p in Path(traj_root).glob("it*"):
        try:
            if p.is_dir():
                it_cands.append((p.stat().st_mtime, p))
        except OSError:
            continue
    # ★ 先剔除「正在跑的那一轮」再切窗口：否则窗口被一个空目录占掉一格
    #   （pooled 少读一轮、latest 直接空转）。名字比对而不是 mtime 比对——mtime 会被
    #   清场/续跑刷新，名字是唯一稳定键（`self._traj_dir = traj_root / f"it{it}"`）。
    # ★ 2026-10-25（修 flake）：**排序也按轮号**，mtime 只做同号兜底。旧实现按 mtime 排，
    #   而 `it{N}` 之间只差几次写盘 ⇒ 同一时间刻度内（Windows 的粗时间戳 / 负载抖动）顺序
    #   会翻：`it1(900)` 反压 `it2(530,423)` ⇒ 「最近一轮」取错 ⇒ 分关 est 被单关值盖掉。
    #   语义上「轮号大 = 更近」是硬事实，mtime 只是代理。
    ordered = [
        p
        for _mt, p in sorted(
            it_cands, key=lambda t: (_iter_no_of(t[1]), t[0]), reverse=True
        )
    ]
    if exclude_it is not None:
        skip = f"it{int(exclude_it)}"
        ordered = [p for p in ordered if p.name != skip]
    # `latest`：从新到旧逐轮看，**第一个真有 shard 的轮**就是「最近一轮」（由下面的累积循环
    #   `added > 0` 提前 break）——空目录 = 正在跑/崩掉的那一轮，不是数据。
    # `pooled`：窗口照旧（每轮都读，空轮只是贡献 0）。
    it_dirs = ordered if agg == "latest" else ordered[: max(1, int(window_iters))]
    games: dict[int, int] = defaultdict(int)
    samples: dict[int, int] = defaultdict(int)
    for it_dir in it_dirs:
        added = 0
        est = _stage_est_rows(it_dir)
        if est is not None:
            # 零落盘轮：shard 目录已删，分关账本就是唯一来源（删前统算，含 local 腿）⇒
            # **不再扫盘**。两份都读会把同几局算两遍（目录还在的 local 腿）。
            for st, (g, s) in est.items():
                if st not in stage_set:
                    continue
                games[st] += g
                samples[st] += s
                added += g
        else:
            for d in walk_shard_dirs(it_dir, with_manifest=True):
                mp = d / MANIFEST_NAME
                try:
                    mm = json.loads(mp.read_text(encoding="utf-8"))
                except (OSError, ValueError):
                    continue
                st = mm.get("stage")
                if st not in stage_set:
                    continue
                n = mm.get("nSamples")
                if not isinstance(n, int):
                    n = mm.get("totalSamples")
                if not isinstance(n, int) or n <= 0:
                    continue
                games[int(st)] += 1
                samples[int(st)] += int(n)
                added += 1
        if agg == "latest" and added > 0:
            break  # 只读这一轮（它真有 shard）
    out: dict[int, int] = {}
    fb = max(0, int(fallback))
    for st in stage_set:
        g = games.get(st, 0)
        s = samples.get(st, 0)
        if g > 0 and s > 0:
            out[st] = max(1, round(s / g))
        else:
            out[st] = fb  # 0 = 无估计（首轮冷启动）
    return out


def _manifest_report(mm: dict, stage: int, seed: int) -> dict:
    """单局 shard manifest → `combine_reports` 消费的聚合 schema（见 `resumed_manifests`）。"""
    if isinstance(mm.get("totalSamples"), int) and "outcomes" in mm:
        # 远端 agent 写回的 manifest 即单局聚合报告（games=1 + outcomes/
        # totalSamples/scoreList/dimLists），combine_reports 直接可消费，透传。
        return mm
    score = mm.get("score")
    return {
        "games": 1,
        # stage/seed 回填：让转换产物自识别（combine_reports 忽略附加键，
        # 测试与排查按身份对账时不再依赖目录遍历顺序）。
        "stage": stage,
        "seed": seed,
        "outcomes": {str(mm.get("outcome", "unknown")): 1},
        "totalSamples": int(mm.get("nSamples") or 0),
        "totalTicks": int(mm.get("ticks") or 0),
        "scoreList": [score] if isinstance(score, (int, float)) else [],
        # dims 细分维度暂不回填（单局 dims→dimLists 映射待统一 schema），只保
        # 证 games/outcomes/ticks/score 口径完整。
        "dimLists": {},
    }


@dataclass(frozen=True)
class ResumedSpec:
    """`resumed_manifests` 的旋钮袋（P0-3：9 参 → 一个对象）。"""

    traj_dir: Path
    wver: str
    exclude: set[tuple[int, int]] | None = None
    only: set[tuple[int, int]] | None = None
    extra_wver: str | None = None
    course_fp: str | None = None
    corpus_fp: str | None = None
    state_init: bool = False
    mem: Mapping[str, dict] | None = None


def resumed_manifests(spec: ResumedSpec) -> list[dict]:
    """收集本轮未采样（不在 exclude）且已 done（wver 匹配）shard 的单局摘要，
    重启续跑时并入聚合，使报告 games/outcomes 仍覆盖完整一轮。

    only 非空时只收计划内 (stage,seed)：跨配置断点（如 seeds_per_stage 4→3 后重启
    同一迭代）目录里会残留旧计划的同权重 shard，不滤则两个语料混进同一份报告、
    games 虚胖到 233/105（2026-08-25 it60 实测）。

    shard manifest 是单局 schema（stage/seed/nSamples/ticks/outcome/score，无
    games/totalSamples 顶层键），必须转换为 combine_reports 消费的聚合 schema；
    exclude=本轮 results 已覆盖的 (stage,seed)。此前不排除也不转换：整轮完成后
    本轮 shard 被原样并入 → combine_reports KeyError('games') 秒崩 → 主循环吞掉
    后 it+=1 静默跳轮（2026-08-24 it2/it3 根因）。

    `mem`（零落盘，2026-10-28）：dispatch 腿回传的 shard **不在盘上** —— 它们的 manifest
    走这条并入报告（否则本轮报告少掉整批局，samples/outcomes 全偏低）。过滤口径与磁盘腿
    逐条同源（wver / D14 / state_init / only / exclude），同一 (stage,seed) 只收一次。
    """
    # 旧签名 9 参 → 一个 spec（P0-3）；下面一次展开，函数体逐字不动。
    traj_dir = spec.traj_dir
    wver = spec.wver
    exclude = spec.exclude
    only = spec.only
    extra_wver = spec.extra_wver
    course_fp = spec.course_fp
    corpus_fp = spec.corpus_fp
    state_init = spec.state_init
    mem = spec.mem
    out: list[dict] = []
    seen: set[tuple[int, int]] = set()
    skip = exclude or set()

    def _take(mm: dict) -> None:
        st, sd = mm.get("stage"), mm.get("seed")
        wv = mm.get("wver")
        if (wv != wver and wv != extra_wver) or not isinstance(st, int) or not isinstance(sd, int):
            return
        if (course_fp or corpus_fp) and not d14_corpus_match(
            str(course_fp or ""), str(corpus_fp or ""), mm
        ):
            return  # D14：跨语料绝不并入本轮报告（判据同源，见 scan_traj_shards）
        if not shard_state_init_ok(mm, state_init):
            return  # 起始分布血缘（P3.5）：别把标准开局的局并进本轮报告
        key = (int(st), int(sd))
        if key in skip or key in seen:
            return
        if only is not None and key not in only:
            return
        seen.add(key)
        out.append(_manifest_report(mm, int(st), int(sd)))

    if traj_dir.exists():
        for d in walk_shard_dirs(traj_dir, with_manifest=True):
            try:
                mm = json.loads((d / MANIFEST_NAME).read_text(encoding="utf-8"))
            except (OSError, ValueError):
                continue
            _take(mm)
    for _name, mm in (mem or {}).items():
        _take(mm)
    return out


def last_completed_iter(jsonl_path: Path) -> int:
    """回读日志最后一个 iteration 事件的迭代号（it 断点续跑），无则 0。"""
    last = 0
    if not jsonl_path.exists():
        return 0
    for line in jsonl_path.read_text(encoding="utf-8").splitlines():
        if not line.strip():
            continue
        try:
            e = json.loads(line)
        except ValueError:
            continue
        if e.get("event") == "iteration" and isinstance(e.get("iter"), int):
            last = max(last, e["iter"])
    return last


def peak_entropy(jsonl_path: Path) -> float | None:
    """回读日志中历史最大 entropy（F4 ENT 相对崩塌基线，DECISIONS §339）。

    续跑时 breaker 的 ent_peak 不能从 None 重新开始，否则重启首轮被当冷启动、
    按绝对电平判定白记连击。无 iteration 事件或无 entropy 字段 → None（真冷启动）。
    """
    if not jsonl_path.exists():
        return None
    peak: float | None = None
    for line in jsonl_path.read_text(encoding="utf-8").splitlines():
        if not line.strip():
            continue
        try:
            e = json.loads(line)
        except ValueError:
            continue
        if e.get("event") != "iteration":
            continue
        ent = e.get("entropy")
        if isinstance(ent, (int, float)):
            peak = ent if peak is None else max(peak, float(ent))
    return peak


def last_rotate_seed(jsonl_path: Path) -> int | None:
    """回读日志最后一个 run_start 的 rotateSeed（课程连续性）。

    rotateSeed 决定 build_pairs 的 (stage,seed) 序列。若跨 relaunch 每次 re-roll（含时间戳），
    重启后下轮课程 seed 与已落盘局不交 ⇒ 断点续跑剔除失效 ⇒ 重跑已完成局（浪费）。续跑继承
    上一个 run_start 的 rotateSeed，使同一 traj 的训练流课程连续，断点续跑跨 relaunch 真正生效。
    """
    if not jsonl_path.exists():
        return None
    seed = None
    for line in jsonl_path.read_text(encoding="utf-8").splitlines():
        if not line.strip():
            continue
        try:
            e = json.loads(line)
        except ValueError:
            continue
        if e.get("event") == "run_start" and isinstance(e.get("rotateSeed"), int):
            seed = e["rotateSeed"]
    return seed
