"""loop_plan —— 把**盘上事实**翻译成调度器能吃的计划（R2c-1 的 IO 边缘）。

职责刻意单一：`loop_scheduler` 是纯调度（可脱离 torch/网络单测）、`loop_tasks` 是纯判据，
本模块是唯一碰盘的地方——读账本得到指针、读 shard 目录得到采集进度、读 commit journal
得到在飞集，拼成一个 `CourseQueue` 的初始内容。

**判据永远朝「不跳」的方向保守**：算不出来的事实一律留默认值（`False`/`0`），
因为 `already_done` 对未知事实返回 `False` ⇒ 任务留在队列里（宁可重做，不可误跳——
误跳会丢一轮语料，这是本仓库最贵的一类 bug）。

**「在等什么」也在本模块算**（`waiting_state`）：它是控制台调度器卡片的那一列，而它的
判据与 `pending_tasks` 同源（在飞集 / 采集进度 / 队列深度）——放到 TS 侧重算就是把同一条
语义写第二遍，两边迟早各说各话。CLI 与本模块是同一份实现的两个渲染面。
"""

from __future__ import annotations

import json
from dataclasses import dataclass
from pathlib import Path
from typing import Any

from common.protocol import COURSE_ENABLE_MARKER
from worker.bc_ledger import inflight_jobs
from worker.commit_journal import CommitJournal
from worker.loop_tasks import RoundFacts, Task, budget_exhausted, pending_tasks, round_tasks
from worker.train_ledger import LedgerSpec, LedgerView, load_ledger


def course_traj(traj_root: str | Path, course: str) -> Path:
    """课程 traj 目录 = `<traj-root>/<课>`（与训练侧 `tmp/<course>` 同布局）。"""
    return Path(traj_root) / course


def settled_shards(traj: Path, it: int) -> int:
    """`traj/it<N>` 下已结算（manifest 落盘）的 shard 数——采集进度的事实口径。

    `write_shard` 先写 npy 后写 manifest ⇒ 有 manifest 即「这一局完整落盘」，
    与断点续跑用的判据同一个（不引入第二套定义）。
    """
    d = Path(traj) / f"it{it}"
    if not d.exists():
        return 0
    try:
        return sum(1 for _ in d.rglob("rl_s*_seed*/manifest.json"))
    except OSError:
        return 0


def inflight_from_journals(traj: Path, it: int | None = None) -> list[dict]:
    """从 `it<N>/commit_journal.jsonl` 读**在飞集**（已发布未回传的提交 + job_id）。

    不传 `it` 时扫所有迭代目录里的 journal（取并集）——「这门课现在到底在等什么」
    是运维最常问的一句话，而答案今天只散在日志里。
    """
    root = Path(traj)
    out: list[dict] = []
    if not root.exists():
        return out
    dirs = [root / f"it{it}"] if it is not None else sorted(root.glob("it*"))
    for d in dirs:
        jp = d / "commit_journal.jsonl"
        if not jp.exists():
            continue
        for rec in CommitJournal(jp).inflight():
            out.append({**rec, "dir": d.name})
    return out


def course_kind(course: str) -> str:
    """课程种类：`'bc'` | `'rl'`（判据 = `curricula/<课>.bc.jsonc` 是否存在）。

    与 `biz/bc_config.is_bc_course` / 控制台 `isBcCourse` 同一份事实（不靠账本事件推断）。
    延迟导入：RL 课程的读面（只读 CLI / 控制台）不因此多付一次 pydantic 导入。
    """
    from worker.bc_config import is_bc_course

    return "bc" if is_bc_course(course) else "rl"


def bc_inflight(traj: Path, *, it: int | None = None) -> list[dict]:
    """BC 课的**在飞集**——与 `inflight_from_journals` **逐字段同形**的记录列表。

    BC 不写 `commit_journal`（那是 RL 远端 PPO / 半离线的 WAL），它的在飞事实在**账本**
    （`publish_job` 的 `job_pending`，见 `worker/bc_ledger.py::inflight_jobs`），`dispatch` 在 job 目录的
    manifest 里。归一成同一形状是刻意的：下游 `waiting_state` 只认这一种记录——不然
    「在等什么」会对 BC 课说谎（它们明明在等 GPU 回传，却因为找不到 journal 而报「没有外部等待」）。

    `job_root` 取默认的 `<traj>/remote-jobs`（`--remote-job-root` 是进程级覆盖，盘上无从得知；
    真用了它，这一课的在飞就看不见——属于已知限度，比猜一个路径好）。
    """
    traj = Path(traj)
    job_root = traj / "remote-jobs"
    out: list[dict] = []
    for rec in inflight_jobs(traj / "training_log.jsonl"):
        rnd = int(rec.get("it") or 0)
        if it is not None and rnd != int(it):
            continue
        jid = str(rec.get("jid") or "")
        out.append(
            {
                "phase": "bc",
                "round": str(rnd),
                "jid": jid,
                "dispatch": job_dispatch(job_root, jid),
                "dir": f"remote-jobs/{jid}",
            }
        )
    return out


def job_dispatch(job_root: Path, jid: str) -> str | None:
    """job manifest 里的 `dispatch`（`hubpush` = hub 中介推给 GPU worker；缺省 = pull 领取）。

    读不到/坏文件 ⇒ None（不抛）：这是观测面，不该因一个半写的 manifest 让整页 500。
    """
    if not jid:
        return None
    try:
        m = json.loads((Path(job_root) / jid / "manifest.json").read_text(encoding="utf-8"))
    except (OSError, ValueError):
        return None
    d = m.get("dispatch") if isinstance(m, dict) else None
    return str(d) if d else None


def inflight_facts(course: str, traj: Path, *, it: int | None = None) -> list[dict]:
    """该课的**在飞集**（判据按课程种类选源）——控制台「在等什么」/CLI 表的共同入口。

    RL = `commit_journal`（`it<N>/commit_journal.jsonl`，半离线/远端 PPO 的 WAL）；
    BC = 账本 `job_pending`（+ job 目录取 dispatch）。两个源在同一天被归一成同一种记录，
    下游只认一种形状（「在等什么」一份实现吃两种课程）。
    """
    if course and course_kind(course) == "bc":
        return bc_inflight(traj, it=it)
    return inflight_from_journals(traj, it)


def course_facts(
    traj: Path,
    *,
    course: str = "",
    iters: int = 0,
    view: LedgerView | None = None,
    spec: LedgerSpec | None = None,
    games_planned: int = 0,
    weights_landed: bool = False,
) -> tuple[RoundFacts, LedgerView]:
    """本轮**盘上事实**（`RoundFacts`）+ 账本视图 —— 只读盘、无副作用。

    只读计划视图（`plan_course`）与单进程 supervisor 的 `facts_fn`（步级幂等判据）用
    **同一份实现**：同一条语义写两遍必然分叉（与「在等什么」同一条规矩）。

    `games_planned`/`weights_landed` 由调用方给（它们来自课程计划与权重账本，本模块不臆测）；
    缺省即「未知」⇒ 对应任务不会被当成已完成（宁可重做，不可误跳）。

    **BC 课程的指针与 RL 不同源**（`course` 给到且是 BC 时走这条路）：BC 的「跑到第几轮」由
    `bc_round_completed` 决定（`biz/bc_ledger.py`），RL 的由 `iteration` 决定（`LedgerSpec`）。
    不传 `course` 时行为与改造前**逐字节相同**（RL）。`iters` 只在 BC 分支用于「有空档时取第一个
    缺轮」；不给（0）则退化为「最大已完成轮 + 1」（不推断是否跑完——算不出的判据不得当完成）。

    ★ BC 分支的 `iteration_recorded` **恒 False**：BC 的「本轮已结算」已由指针本身表达
    （指针跳过已完成轮），不需要第二个字段重述同一件事（否则两处一旦不一致就是跳轮）。
    """
    traj = Path(traj)
    if course and course_kind(course) == "bc":
        from worker.bc_ledger import bc_progress

        prog = bc_progress(traj / "training_log.jsonl", int(iters or 0))
        facts = RoundFacts(
            it=int(prog.next_it),
            games_settled=0,
            games_planned=0,
            weights_landed=False,
        )
        # 空视图（`path` 指向本课账本）：BC 的展示面字段（iterations/verdict…）由控制台的
        # BC 面板读自己的事件，不经 RL 的 `LedgerSpec` 解释（它认不出 bc_* 事件）。
        return facts, LedgerView(path=traj / "training_log.jsonl")
    v = view if view is not None else load_ledger(traj / "training_log.jsonl", spec)
    it = int(v.next_it)
    facts = RoundFacts(
        it=it,
        iteration_recorded=any(r.it == it for r in v.rows),
        games_settled=settled_shards(traj, it),
        games_planned=int(games_planned),
        weights_landed=bool(weights_landed),
    )
    return facts, v


def round_tasks_for(course: str, it: int, params: dict | None = None) -> list[Task]:
    """一轮的任务表——**粒度按课程种类选**（`'bc'` ⇒ 单个轮任务）。

    13 步表是 RL 的一轮（rollout/ppo/eval/门禁…）——BC 的一轮是"采语料 → 发布 → 等回传 →
    落位归档"，把它映射到那张表就是给另一类课程发错的待办（执行体会响亮 ABORT，不是静默跳步）。
    两种粒度都由 `LoopRunner` 同一份执行体消费（BC 的引擎只实现 `run_one_round`）。
    """
    if course_kind(course) == "bc":
        from trainer.loop_runner import ROUND_KIND

        return [Task(course=course, it=int(it), kind=ROUND_KIND, params=dict(params or {}))]
    return round_tasks(course, it, params)


def plan_course(
    course: str,
    traj: Path,
    *,
    view: LedgerView | None = None,
    spec: LedgerSpec | None = None,
    games_planned: int = 0,
    weights_landed: bool = False,
    iters: int = 0,
) -> tuple[int, list[Task], dict]:
    """课程当前的（指针, 待办任务表, 事实）——调度器 `planner` 的生产实现。

    不传 `view` 时自己扫一遍账本（= 开课/续跑读一次，用户口径）。
    `games_planned`/`weights_landed` 由调用方给（它们来自课程计划与权重账本，本模块
    不臆测）；缺省即「未知」⇒ 对应任务不会被当成已完成。

    粒度与指针都按课程种类走（BC ⇒ 单个轮任务 + `bc_round_completed` 指针），见
    `round_tasks_for` / `course_facts`。

    `iters`（**RL 课**的预算，0 = 不限）：跑满 ⇒ 空任务表 ⇒ `Supervisor.add_course`
    自然置 `QUEUE_DONE`（读面「已收官」，§1.5）。判据与真 trainer **同一处**
    （`budget_exhausted`），不在本模块重写一遍；BC 的预算已由 `bc_progress(iters)` 表达
    （指针跳过已完成轮），故这里只对 RL 加这道闸。读不到 iters ⇒ 0 ⇒ 行为与今天相同。
    """
    traj = Path(traj)
    facts, v = course_facts(
        traj,
        course=course,
        iters=iters,
        view=view,
        spec=spec,
        games_planned=games_planned,
        weights_landed=weights_landed,
    )
    it = int(facts.it)
    if course_kind(course) == "rl" and budget_exhausted(it, iters):
        tasks: list[Task] = []
    else:
        tasks = pending_tasks(round_tasks_for(course, it), facts)
    facts_dump = {
        "it": it,
        "iteration_recorded": facts.iteration_recorded,
        "games_settled": facts.games_settled,
        "games_planned": facts.games_planned,
        "weights_landed": facts.weights_landed,
        "iterations": v.iterations_n,
        "last_verdict": v.last_verdict,
        "train_sec_total": round(v.train_sec_total, 1),
        "soft_remediate_count": v.soft_remediate_count(frozenset({"plateau"})),
        "kl_streak": v.kl_streak,
    }
    return it, tasks, facts_dump


#: `waiting_state` 的 kind 取值（控制台按它上色/排优先级；文案已是给人读的整句）。
WAIT_INFLIGHT = "inflight"
WAIT_COLLECT = "collect"
WAIT_IDLE = "idle"
WAIT_READY = "ready"
#: ★ 2026-10-05（plan/course-startup-recover §3.2）：课程配置**不可开课**（整课会被 trainer
#: 跳过）——不是「在等什么」的第五种等待，而是「这一轮根本起不来」；此前被误报成 `ready`。
WAIT_BLOCKED = "blocked"
#: ★P1-3（plan §3.5）：被接管的课 = **等待**（云机在跑这一段），不是「已收官」。
#: ★M2：取值 `offline` → `held`（判据从 rl-config 的 `rollout_src=run` 换成 hub 的 hold）。
WAIT_HELD = "held"


def course_is_held(args: Any) -> bool:
    """这门课现在是不是**被接管**（云机在跑这一段）——**唯一判据**（★P1-3 / ★M2）。

    直接转给 `trainer/loop_hold.course_held`（与 `step_course_iter` **同一处裁决**：
    hub 直问 ∨ 控制文件缓存；写第二套必然分叉：R2c-3 的教训）。读不到（BC 课 / 合成 args
    缺项 / hub 与文件都问不到）⇒ False（不吃旧行为：**不接管** = 本机照跑）。
    """
    try:
        from trainer.loop_hold import course_held

        return course_held(args)
    except Exception:
        return False


@dataclass(frozen=True, kw_only=True)
class WaitingSpec:
    """`waiting_state` 的旋钮袋（P0-3：10 参 → 一个对象）。"""

    inflight: list[dict]
    games_settled: int
    games_planned: int
    pending: int
    current: str
    finished: bool = False
    it: int = 0
    iters: int = 0
    blocked: str = ""
    held: bool = False


def waiting_state(spec: WaitingSpec) -> tuple[str, str]:
    """按**盘上事实**回答「这门课在等什么」→ `(kind, 文案)`。

    控制台调度器卡片的「在等什么」列与控制台外的 CLI 表用的是**同一个函数**（不在 TS 重算：
    同一条语义写两遍必然分叉）。回答的是【若交给单进程 supervisor，这一轮为何还没走完】：

    · `inflight` —— 有已发布未回传的 job（**唯一真正的外部等待**：结果在别的进程/机器上，
      也是运维唯一能干预的那一类；phase@round/jid 由 `commit_journal.inflight()` 给出）；
    · `collect`  —— 本轮已在盘上落了一部分局、但配额未满（或配额未知）：卡在采集上；
    · `idle`     —— 本轮没有待办（账本已结算 / 未开训）；
    · `blocked`  —— 课程配置**不可开课**（`course_openable` 判失败；2026-10-05 事故：整课被
      trainer 跳过、只读视图却报 ready）——优先级在 collect 之后、ready 之前，且只在
      `pending>0` 时报（无待办的课没有「起不来」的待办语义）；
    · `ready`    —— 没有外部等待，下一步可直接推进。

    ★ **`games_planned` 判据诚实性**：今天盘上没有任何地方记「本轮计划多少局」（只有课程计划
    知道，在 `biz/plan.py` 里）。CLI 因此传 0 = 未知，此时 `collect` 只报已落局数、不报分数；
    真 supervisor 带上课程计划后会走到带分母的那条文案。这与 `already_done` 同一条规矩：
    算不出来的事实**不得当成完成**，也不得编出分母。

    `finished=True`（调用方用 `budget_exhausted(it, iters)` 算好，与真 trainer 同源）⇒
    返回 `WAIT_IDLE` + 说清是**哪种** idle 的文案（不新增 `WAIT_*` kind：收官在语义上就是
    "没有待办"，缺的只是文案；pill 的「已收官」走 `state='done'`，不吃这一列）。

    `held=True`（★P1-3 引入，★M2 换词；调用方用 `course_is_held(args)` 算好）⇒ `WAIT_HELD`：
    被接管的课是**在等云机**，不是收官——旧的离线早退把它当 `done(final=True)`，于是这一列
    显示成「已收官」（R1-e）。
    """
    # 旧签名 10 参 → 一个 spec（P0-3）；下面一次展开，函数体逐字不动。
    inflight, games_settled = spec.inflight, spec.games_settled
    games_planned, pending, current = spec.games_planned, spec.pending, spec.current
    finished, it, iters = spec.finished, spec.it, spec.iters
    blocked, held = spec.blocked, spec.held
    if finished:
        return WAIT_IDLE, f"已跑满 it{it - 1}/{iters}（改大 iters 后需 停→开 重新入队）"
    if held:
        # ★P1-3：被接管的课本机不跑（云机在跑这一段）——这一档写在 `inflight` 之前：它不派
        # 本机队列项，报「在等什么」时必须先说清原因，否则会显示成「本轮无待办」而让人以为
        # 是「已收官」（R1-e 的读面症状）。文案与 `loop_round_steps.HELD_WAIT_HINT` 同义。
        return WAIT_HELD, "云机接管中：自主 worker 正在跑这段（15 分钟无回传自动恢复协作派发）"
    if inflight:
        what = "、".join(f"{r.get('phase', '?')}@{r.get('round', '?')}" for r in inflight[:3])
        if len(inflight) > 1:
            # 多条在飞 = 一轮里「发布后换节点重发」或跨轮残留；全列出来没法读，只给计数 +
            # 前三条相位（要细节看同行的 inflight 条目 / hub 队列）。
            return WAIT_INFLIGHT, f"等 {len(inflight)} 个远端任务回传（{what}）"
        jid = str(inflight[0].get("jid") or "")
        via = str(inflight[0].get("dispatch") or "")
        tail = f"（jid={jid[:12]}{f' via {via}' if via else ''}）" if jid else ""
        return WAIT_INFLIGHT, f"等远端回传：{what}{tail}"
    complete = games_planned > 0 and games_settled >= games_planned
    if games_settled > 0 and not complete:
        if games_planned > 0:
            return WAIT_COLLECT, f"等采集落盘（{games_settled}/{games_planned} 局）"
        return WAIT_COLLECT, f"采集中：已落 {games_settled} 局"
    if pending <= 0:
        return WAIT_IDLE, "本轮无待办（账本已结算 / 未开训）"
    if blocked:
        return WAIT_BLOCKED, f"课程起不来：{blocked}"
    return WAIT_READY, f"无外部等待，下一步 {current or '?'}"


def course_openable(course: str) -> tuple[bool, str]:
    """只读判据：这门课能不能被 `open_course` 打开（**复用同一条校验链**，零副作用）。

    实现单点 = `worker.course_args.course_openable`（RL 链：与 `open_course` 第一段逐字段
    同源；只读视图不另写一份 `if _ki > 0 and not ref: raise`）。本函数只加**覆盖边界**：
    BC 课走 `_open_bc_course` 另一条链（含传输解析），**不覆盖** ⇒ 一律 `(True, "")`
    （BC 的起不来由 P0 复活通道兜底；不在这里把「没判过」写成「坏」）；serve 级 `--mode`
    只读端拿不到 ⇒ 判据对应「无 serve 级 argv」的校验结果（plan/course-startup-recover §4.1）。
    """
    if course_kind(course) == "bc":
        return True, ""
    from worker.course_args import course_openable as _openable  # 延迟导入：不为模块加载付代价

    return _openable(course)


def course_enabled(traj: str | Path) -> bool:
    """这门课是否被**显式开课**（`<traj>/training-enabled.txt` 存在）。

    标记由控制台「开课」写、「停课」删（`actions/course-lifecycle.ts`）；训练侧的发现表
    必须过这一道闸——否则 tmp/ 下的历史课会被一起拉起来跑（见 `COURSE_ENABLE_MARKER`）。
    """
    return (Path(traj) / COURSE_ENABLE_MARKER).exists()


def enabled_courses(traj_root: str | Path) -> list[str]:
    """**发现模式下的课程表**：有账本 ∧ 被显式开课（用户口径 2026-09-20）。

    与 `discover_courses` 的关系：前者是「盘上有哪些**跑过**的课」（控制台的课程下拉用它，
    历史课必须仍可选/可看），后者是「这门课**现在在训**」——只有开过课的才算。
    """
    return [c for c in discover_courses(traj_root) if course_enabled(course_traj(traj_root, c))]


def discover_courses(traj_root: str | Path) -> list[str]:
    """扫 `<traj-root>/*/training_log.jsonl` 得到**盘上已有的**课程表。

    「有账本 = 这门课在这里跑过」是文件系统事实，不需要注册表（R1 的同一原则）。
    ⚠ 它**不是**「哪几门课在训」：「在训」的判据是 `enabled_courses`（开课标记）——
    把这两件事混为一谈的后果是进程一起来就把历史课全拉去训练（2026-09-20 实测）。

    `_` 前缀目录**不是课程**（2026-12-07）：`tmp/_temp-jobs/` 是临时脚本 job 的
    hub 工作根（有账本与开课标记才能被 hub 派发），与 dashboard 的
    `isCourseName`（`dashboard/src/server/course-metrics/meta.ts`）同一条排除规则。
    否则 trainer 会把它当一门没有 curricula 的课，整课报「配置不可开课」。
    """
    root = Path(traj_root)
    if not root.exists():
        return []
    out: list[str] = []
    for d in sorted(p for p in root.iterdir() if p.is_dir()):
        if d.name.startswith('_'):
            continue
        if (d / "training_log.jsonl").exists():
            out.append(d.name)
    return out
