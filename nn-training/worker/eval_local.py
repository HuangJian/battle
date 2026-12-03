"""eval_local —— 干净评估的纯函数/无状态工具（2026-09-02 从 eval_dispatch.py 拆出）。

干净评估（2026-08-24，用户指令）：用各节点已缓存的同权重跑固定语料贪心局。
两股噪声都消掉：动作 argmax 无探索噪声、(stage,seed) 语料恒定 → 跨 checkpoint
配对可比（同 seed 胜负是确定事件）。本模块只含无状态工具与台账结算（尾巴策略已下沉 `biz/eval_yield.py`，S5 第十二刀）——
派发/对账状态机在 trainer/eval_dispatch.py::EvalDispatcher（OO 化）。
"""

from __future__ import annotations

import json
import os
import subprocess
import time
from dataclasses import dataclass
from pathlib import Path
from typing import Any

# 单局看门狗口径：**一律通过模块属性读**（`game_watch.X`）——import 会把值抄成第二份绑定，
# 测试 patch 了 game_watch 那份、调用点还在读旧绑定就是静默的错口径。
from common import game_watch
from common.log import log
from common.paths import REPO_ROOT
from common.platform_utils import KILL_REAP_SEC, keep_unreaped, kill_process_tree, popen_own_group
from common.protocol import EVAL_SCRIPT as _EVAL_SCRIPT
from common.protocol import UnreapableChildError

# ---------------------------------------------------------------------------
# 评估种子池 + summary 结算已下沉 `worker/eval_track.py`（S5 第三刀，2026-09-27）。
# 实现搬家、名字留门面：全仓调用点与测试一行不改。
# 2026-10-22：双轨（锚点/轮转 + 过拟合报警）退场，门面同步删掉那些名字。
# ---------------------------------------------------------------------------
from worker.eval_track import (
    EVAL_SEEDS as EVAL_SEEDS,
)
from worker.eval_track import (
    _acc as _acc,
)
from worker.eval_track import (
    _ratio as _ratio,
)
from worker.eval_track import (
    a_eval_seed_list as a_eval_seed_list,
)
from worker.eval_track import (
    report_winrate_safe as report_winrate_safe,
)
from worker.eval_track import (
    settle_eval_summary as settle_eval_summary,
)

# ---- 「评估让位/份额（尾巴）策略」已下沉 `biz/eval_yield.py`（S5 第十二刀，2026-09-27）-----
# 实现搬家、名字留门面：旧 import 路径继续成立（「名字是契约，位置不是」）。判据与公式
# （份额预留 / 让位与放行档 / 尾巴越窗与收拢）只有一个实现点，读者是派发侧
# （`trainer/eval_dispatch`）与边界侧（`trainer/loop_eval`）——不是本文件的运行器。
from worker.eval_yield import (
    EVAL_INFLIGHT_GRACE_SEC as EVAL_INFLIGHT_GRACE_SEC,
)
from worker.eval_yield import (
    EVAL_JOIN_SOFT_SEC_DEFAULT as EVAL_JOIN_SOFT_SEC_DEFAULT,
)
from worker.eval_yield import (
    EVAL_LOCAL_EARLY_EPOCHS_DEFAULT as EVAL_LOCAL_EARLY_EPOCHS_DEFAULT,
)
from worker.eval_yield import (
    EVAL_LOCAL_RELEASE_GRACE as EVAL_LOCAL_RELEASE_GRACE,
)
from worker.eval_yield import (
    EVAL_LOCAL_SLOTS_DEFAULT as EVAL_LOCAL_SLOTS_DEFAULT,
)
from worker.eval_yield import (
    early_epoch_reached as early_epoch_reached,
)
from worker.eval_yield import (
    eval_join_soft_sec as eval_join_soft_sec,
)
from worker.eval_yield import (
    eval_local_early_epochs as eval_local_early_epochs,
)
from worker.eval_yield import (
    eval_tail_overran as eval_tail_overran,
)
from worker.eval_yield import (
    hold_for_local as hold_for_local,
)
from worker.eval_yield import (
    local_gate_release_plan as local_gate_release_plan,
)
from worker.eval_yield import (
    release_local_gate_if_starved as release_local_gate_if_starved,
)
from worker.local_eval_error import LocalEvalProcessError as LocalEvalProcessError

EVAL_ITER_SUFFIX = "ev"  # eval iterId = {runId}.{it}ev → 与采集任务在 agent 结果缓存中键空间隔离

# it0 基线评估（2026-09-12 用户）：in-loop eval 的配对基准恒为课程 bc 权重的
# 干净评估，由主循环在 rollout 收官后派发、落账前每轮重试（baseline_summary_landed）。
# 它不是训练迭代（没有 iteration 事件）⇒ 课程结束门的趋势判据按 `iter <= 0` 把它
# 排除（gate_check.read_trend_rows），控制台/配对裁判仍用它当基线。账本双向隔离：
# 基线按 iter==0（且排除 B/C source 行）去重，A-eval 按 min_iter=1 去重。
BASELINE_EVAL_ITER = 0
#: it0 基线「缺口大到不算落账」的阈值（plan/eval-baseline-undispatched §2 P1-1，2026-10-08）：
#: 分母 = `games + dropped`（与控制台「缺 N / 共 N」同口径）。2% 的取法：单局节点失败
#: （1/400 = 0.25%）仍算落账，不因噪声重派；it0 实测的 95/200 = 47.5% 重派。
BASELINE_DROP_FRAC_MAX = 0.02
#: 基线重派预算（轮）：**计数从账本导出**（同 wver 的 it0 summary 行数）而不是内存计数
#: ⇒ 跨进程重启依然成立（内存计数一重启就回满，"上限 3" 就是句空话）。
BASELINE_RETRY_MAX = 3
EVAL_TASK_ATTEMPTS = 2  # 单局重试上限（**非瞬断**）；超限放弃并计数（权重切换后未完成局自然作废）
#: 瞬断（背压/抖动/句柄忙）的**唯一**额外预算（plan/eval-gap-honesty D2，2026-10-18）：
#: 与真失败同一把梯子，只是够高到扛过一次目录/挂载抖动，又短到不会在持续故障上空转到窗口到期。
#: 一个预算只留一个名字——不再另设 `LOCAL_TRANSIENT_MAX`（评审 F6）。
EVAL_TASK_ATTEMPTS_TRANSIENT = 4
#: eval 行**落盘**失败的原地重试次数（plan/eval-final-round-and-dropped S2，2026-10-02）：
#: 失败边界是「eval 行 append 成功」——行没落盘就不算结算；本机落盘问题不重跑整局，
#: 原地重试后仍失败则记 `record-failed` meta + 计入 summary.missing（不再静默消失）。
EVAL_RECORD_RETRY_MAX = 2


# 逐局 eval 行 schema + 账本 I/O 已下沉 `biz/eval_rows.py`（S5 第一刀，2026-09-27）
# 实现搬家、名字留门面：全仓调用点与测试一行不改（「名字是契约，位置不是」）。
# ---------------------------------------------------------------------------
from worker.eval_rows import (
    EVAL_CENSUS_KEYS as EVAL_CENSUS_KEYS,
)
from worker.eval_rows import (
    EVAL_LOOT_KEYS as EVAL_LOOT_KEYS,
)
from worker.eval_rows import (
    EVAL_V8_KEYS as EVAL_V8_KEYS,
)
from worker.eval_rows import (
    EVAL_V9_KEYS as EVAL_V9_KEYS,
)
from worker.eval_rows import (
    EVAL_V10_KEYS as EVAL_V10_KEYS,
)
from worker.eval_rows import (
    EVAL_V11_KEYS as EVAL_V11_KEYS,
)
from worker.eval_rows import (
    EVAL_V12_KEYS as EVAL_V12_KEYS,
)
from worker.eval_rows import (
    EVAL_V13_KEYS as EVAL_V13_KEYS,
)
from worker.eval_rows import (
    _read_ledger_rows as _read_ledger_rows,
)
from worker.eval_rows import (
    _summary_games as _summary_games,
)
from worker.eval_rows import (
    append_eval_rows as append_eval_rows,
)
from worker.eval_rows import (
    append_eval_summaries as append_eval_summaries,
)
from worker.eval_rows import (
    eval_census_fields as eval_census_fields,
)
from worker.eval_rows import (
    eval_loot_fields as eval_loot_fields,
)
from worker.eval_rows import (
    eval_mechanism_fields as eval_mechanism_fields,
)
from worker.eval_rows import (
    eval_metric_fields as eval_metric_fields,
)
from worker.eval_rows import (
    eval_ring_fields as eval_ring_fields,
)
from worker.eval_rows import (
    eval_row as eval_row,
)
from worker.eval_rows import (
    eval_row_key as eval_row_key,
)
from worker.eval_rows import (
    eval_row_keys as eval_row_keys,
)
from worker.eval_rows import (
    eval_summary_key as eval_summary_key,
)
from worker.eval_rows import (
    eval_v8_fields as eval_v8_fields,
)
from worker.eval_rows import (
    eval_v9_fields as eval_v9_fields,
)
from worker.eval_rows import (
    eval_v10_fields as eval_v10_fields,
)
from worker.eval_rows import (
    eval_v11_fields as eval_v11_fields,
)
from worker.eval_rows import (
    eval_v12_fields as eval_v12_fields,
)
from worker.eval_rows import (
    eval_v13_fields as eval_v13_fields,
)
from worker.eval_rows import (
    merge_eval_rows as merge_eval_rows,
)
from worker.eval_rows import (
    read_eval_rows as read_eval_rows,
)
from worker.eval_rows import (
    read_eval_summary_rows as read_eval_summary_rows,
)


def run_eval_runner_capture(
    cmd: list[str],
    timeout_sec: float,
    cwd: str | None = None,
    *,
    label: str = "",
    log_fn: Any = None,
    kind: str = "eval",
    attempt: int = 1,
) -> subprocess.CompletedProcess[str]:
    """跑一次导出器并**捕获文本输出**（显式 UTF-8 + errors=replace）。

    必须显式给 encoding：win32 中文机的 locale 是 gbk（cp936），而 bun 的输出里带
    UTF-8 字节 ⇒ 默认解码在 `subprocess` 的 **reader 线程**里抛 UnicodeDecodeError，
    后果两条（2026-09-22 evalA 实测，65 次/100 局）：
      ① 父进程日志被整片 `Exception in thread ... _readerthread` traceback 刷屏；
      ② **captured stdout/stderr 直接丢成 None**（异常死在读线程，`communicate`
         不重抛）⇒ 下面那句失败 RuntimeError 只剩 rc、诊断信息全没（响亮错误变哑巴）。
    同 `trainer/queue.bun_version` 的处置（那里早就写对了，这里是漏网的一个）。

    `cwd=None` 缺省 = 仓库根（本机/控制台路径，历史行为逐字节不变）；云机离线评估显式给
    TS 运行时树根（云上没有仓库，见 `run_local_eval_game` 的 `cwd` 形参）。

    **停滞看门狗**（2026-09-22，与 rollout 同一套口径 `common/game_watch.py`）：用 Popen +
    轮询代替一次 `subprocess.run(timeout=)`——后者在局卡住期间什么都看不见，只能等超时；
    现在单局超过 `SLOW_GAME_WARN_SEC`（5s，正常亚秒~几秒级）就**点名**打一行 WARN（带 `s3/d7`），
    到 `timeout_sec` 才 kill 并按 `TimeoutExpired` 上抛（语义与 `subprocess.run` 逐字一致，
    包括异常体里的 captured output——诊断不能被超时吃掉）。

    **收不了尸是另一档**（2026-09-25）：SIGKILL 之后 `KILL_REAP_SEC` 内连输出都收不回来 ⇒ 抛
    `UnreapableChildError`（机器级停滞），不是普通超时——调用方对它**不原地重跑**（旧写者可能
    还活着 ⇒ 同一目录上两个写者写同一份产出），而是清掉半截产出后整轮重投（见
    `remote/offline_eval.run_cloud_eval` 的轮循环）。分类就住在这个抛出点上：调用方拿到的
    异常类型就是它唯一能用的判据。

    软告警与硬顶同值（默认 5s = 5s）时不重复打 WARN：超时行的抛出体自己带着局身份与现场。
    """
    proc = subprocess.Popen(
        cmd,
        cwd=str(cwd or REPO_ROOT),
        stdout=subprocess.PIPE,
        stderr=subprocess.PIPE,
        text=True,
        encoding="utf-8",
        errors="replace",
        # 自带进程组（POSIX）：超时时能把导出器自己带的子进程一起 SIGKILL（只杀父进程会留下孤儿）。
        **popen_own_group(),
    )
    t0 = time.time()
    warned = False
    while True:
        try:
            out, err = proc.communicate(timeout=game_watch.GAME_POLL_SEC)
            break
        except subprocess.TimeoutExpired:
            elapsed = time.time() - t0
            if (
                not warned
                and not game_watch.warn_is_redundant(timeout_sec)
                # 点名线跟着本次硬顶走（面板的 tick 预算抬硬顶时不得再报假慢局）
                and elapsed >= game_watch.slow_warn_sec(timeout_sec)
            ):
                warned = True
                (log_fn or log)(
                    game_watch.slow_warn_line(
                        kind, label or "?", elapsed, timeout_sec, attempt, " ".join(cmd[:3])
                    )
                )
            if elapsed >= timeout_sec:
                kill_process_tree(proc)
                # ★ 这一步曾经是裸 `proc.communicate()`（**无上限**）：子进程卡在不可中断的 IO
                # 里（D 状态）时它永远读不到 EOF ⇒ 一个 slot 永远出不来、而且什么都看不见
                # （2026-09-25 云机「rollout 卡死机器半天」的同源形态，见
                # `common.platform_utils.reap_bounded`）。有上限之后：尾巴收不到就收不到（诊断少一点
                # 也比挂住强），本局按**机器级停滞**上抛（`UnreapableChildError`）——它和普通
                # 超时是两档，调用方按那个分类决定「原地重跑」还是「整轮重投、只补没评的局」
                # （见 `remote/offline_eval.run_cloud_eval` 的轮循环）。
                try:
                    out, err = proc.communicate(timeout=KILL_REAP_SEC)
                except subprocess.TimeoutExpired:
                    keep_unreaped(proc)  # 非阻塞地等它哪天退出再收尸（sweep_unreaped）
                    (log_fn or log)(
                        f"WARN {kind} 单局子进程杀不掉：{label or '?'} —— SIGKILL 之后"
                        f" {KILL_REAP_SEC:g}s 内连输出都收不回来（pid={proc.pid}，很可能卡在不可"
                        f"中断的 IO 里）——本局按机器级停滞上抛，不再等它"
                    )
                    raise UnreapableChildError(
                        f"{kind} 单局子进程杀不掉：{label or '?'} —— SIGKILL 之后"
                        f" {KILL_REAP_SEC:g}s 内回收不了（pid={proc.pid}）"
                    ) from None
                raise subprocess.TimeoutExpired(
                    cmd, timeout_sec, output=out, stderr=err
                ) from None
    return subprocess.CompletedProcess(cmd, int(proc.returncode or 0), out, err)


@dataclass(frozen=True, kw_only=True)
class EvalGameSpec:
    """本机直跑一局的全部旋钮（原 `run_local_eval_game` 的 25 个参数，P0-3）。

    **为什么是对象**（2026-11-21，`python.refactor.md` §P0-3）：25 个参数里 9 个是位置语义
    （`bun/weights/stage/seed/out_dir/max_ticks/difficulty/timeout_sec/wver`），抄错一格就是
    「评估了别的关/别的权重」而没有任何报错 —— 这是评估对账最贵的错法。同形先例：
    `remote/publish_spec.PublishSpec`（§229/§230 那一族的 PublishSpec / RoundSpec /
    RunSetup / RescanSpec / JobExecSpec）。

    `kw_only` 是刻意的：字段再多也只能按名字给，杜绝「靠顺序记 9 个位置参数」。
    """

    #: bun 可执行文件（节点侧由工具链解析，本机走 PATH）。
    bun: str
    #: 权重**冻结快照**（不是 `rl_path`：主循环 PPO 会原地覆盖它）。
    weights_snapshot: str
    stage: int
    seed: int
    out_dir: Path
    max_ticks: int
    difficulty: str
    timeout_sec: float
    wver: str
    #: 课程自定义关（`stageParams` 的 `stageJson`）。
    stage_json: str = ""
    lives_override: int | None = None
    player_level: int | None = None
    #: T1.2 policy 透传（EvalBench C 层 God 基线；'god' → export-eval-game 真 God-AI，
    #: 权重快照不需存在但调用方仍传 —— 本地直跑与节点同报告 schema）。
    policy: str = "nn"
    #: 控制台「导出 replay」（`biz/eval_replays_once.py`）：非空 = 整局输入录成 .replay
    #: 写入该目录（`export-eval-game --replay`；评估语义零变化）。
    replay_dir: str = ""
    #: 导出器的执行根（缺省 = 仓库根）。云机离线评估传 TS 运行时树的根 —— 云上没有「仓库」。
    cwd: str | None = None
    #: 慢局告警的落点（缺省 = `biz.log` 的 log）。云机传 run_loop 自己的 log，让「哪一局慢」
    #: 与那段训练的日志同册。
    log_fn: Any = None
    #: 第几次尝试（重试由调用方负责，见 `remote/offline_eval`）——只进告警行。
    attempt: int = 1
    #: 长驻 worker 池：非空时**先试池**，池没能服务这一局就回退一次性 `bun`。
    pool: Any = None
    #: R2 事件 rung（`plan/new-era-stop.plan.md` §6）：True ⇒ 均匀 K ∪ threat-ONSET + Δt≥3。
    decision_events: bool = False
    #: 决策周期 K（`plan/k5-rhythm.plan.md`）：仅 ≠10 才透传，缺省命令逐字节不变。
    decision_k: int = 10
    #: 评估/部署链推理规则（课程 `inference_rules.*`）：仅在激活时透传。
    skip_steel_only_shots: bool = False
    break_bricks_on_path: bool = False
    suppress_useless_fire: bool = False
    suppress_lead_miss_fire: bool = False
    #: Hybrid opening（一次性课程评估 `--opening-connect`）：与节点 agent 同口径；
    #: 激活时**绕开长驻池**（池 worker 的旗标在启动时就固定了）。
    opening_connect: bool = False
    #: intent target 规则（2026-11-29）：空 = nearest；`defense` 透传为 `--target-mode`。
    target_mode: str = ""
    #: option 承诺时长（2026-12-03）：0 = 执行器默认 30；>0 透传为 `--replan-ticks`。
    #: 只对 option 线（hier-option / -residual / option-low）有语义。
    replan_ticks: int = 0
    #: E1 诊断臂（2026-12-03，仅 policy=intent-oracle）：不提交白名单。
    oracle_no_filter: bool = False
    #: E1 固定意图诊断臂（仅 policy=intent-oracle）：空 = 用 oracle 选择。
    oracle_fixed_intent: str = ""
    #: option 纯委托诊断臂（2026-12-03，hier-option 线）：targetKind 恒 none。
    option_delegate: bool = False
    #: option 条件强制槽诊断臂（2026-12-03）：`<when>:<slot>`；空 = 不干预。
    force_slot_when: str = ""
    #: option 条件强制意图诊断臂（2026-12-03）：`<when>:<INTENT>`；空 = 不干预。
    force_intent_when: str = ""
    #: `race-gated` 的累计受压门（P'-6.3）：`pressure >= gate` 才触发。0 = 不传（用 export 侧缺省 0.30）。
    pressure_gate: float = 0.0
    #: `race-gated` 的预热窗口数（0 = 不预热）。
    pressure_warmup: int = 0
    #: 击杀轨迹诊断（每 500 拍记 killCount）。
    kill_trace: bool = False
    #: opening 全局臂（已连通的关也接管）。
    opening_all: bool = False
    #: opening 方案 C（只接管移动）。
    opening_move_only: bool = False
    #: opening 方案 A：只在连续 N 拍零位移时接管（0 = 关）。
    opening_stuck: int = 0


def eval_argv(spec: EvalGameSpec) -> list[str]:
    """一局 eval 的完整 argv（**纯函数**：只读 spec，不碰盘/不起进程）。

    抽出来的理由：argv 是「本机腿与节点腿是否同口径」的唯一事实源，此前只能靠
    monkeypatch 子进程捕获来断言（`tests/test_whitebox_mutation_budget.py` 对
    monkeypatch 只减不增）。纯函数让单测直接对拍，同时保证 `run_local_eval_game`
    与长驻池送的是同一份 argv（池按 `cmd[1:]` 建任务）。
    """
    cmd = [
        spec.bun,
        # 单一来源（`common/protocol.EVAL_SCRIPT`）：池按脚本名建，两侧写两份就等着谁先漂
        _EVAL_SCRIPT,
        "--weights",
        spec.weights_snapshot,
        "--out",
        str(spec.out_dir),
        "--stage",
        str(spec.stage),
        "--seed",
        str(spec.seed),
        "--difficulty",
        spec.difficulty,
        "--max-ticks",
        str(spec.max_ticks),
        "--wver",
        spec.wver,
        "--node-label",
        "local",
    ]
    # M1d 双侧同规：课程自定义关 stageJson + lives/level 覆盖（plan §6/§5.2）
    if spec.stage_json:
        cmd += ["--stage-json", spec.stage_json]
    if spec.lives_override is not None:
        cmd += ["--lives-override", str(spec.lives_override)]
    if spec.player_level is not None:
        cmd += ["--player-level", str(spec.player_level)]
    # T1.2：非 nn 策略透传（god 局权重文件不需要，export 侧忽略 --weights）。
    if spec.policy and spec.policy != "nn":
        cmd += ["--policy", spec.policy]
    # 执行器权重与 `--weights` 槽位分开：intent-exec/hier-option → --intent-weights，
    # goal/goal-god → --goal-weights。统一 eval 入口（eval-course-ckpt.ts）把
    # 同一份快照按 policy 透传，本机直跑必须与节点 sampler-agent 同口径：
    # sampler-agent.ts runGame 对 goal 推 --goal-weights、对 intent 推 --intent-weights。
    if spec.policy in ("intent-exec", "hier-option"):
        cmd += ["--intent-weights", spec.weights_snapshot]
    if spec.policy in ("goal", "goal-god"):
        cmd += ["--goal-weights", spec.weights_snapshot]
    # intent target 规则（2026-12-03 fail-closed）：option 线必须显式传，nearest 也传——
    # 导出器不许静默落回缺省（缺省曾把 defense 权重评成 54.29%）。
    if spec.policy in ("hier-option", "hier-option-residual", "option-low"):
        cmd += ["--target-mode", spec.target_mode or "nearest"]
    elif spec.target_mode == "defense":
        cmd += ["--target-mode", "defense"]
    # option 承诺时长：仅非默认值透传（0 = 执行器默认 30，命令逐字节不变）。
    # ⚠ 必须在长驻池判断**之前**拼进 cmd：池按 argv 建任务参数，漏拼 = 静默跑 30。
    if int(spec.replan_ticks) > 0:
        cmd += ["--replan-ticks", str(int(spec.replan_ticks))]
    # E1 诊断臂：仅激活时透传（缺省 = 历史语义，命令逐字节不变）。
    if spec.oracle_no_filter:
        cmd += ["--oracle-no-filter"]
    if spec.oracle_fixed_intent:
        cmd += ["--oracle-fixed-intent", spec.oracle_fixed_intent]
    if spec.option_delegate:
        cmd += ["--option-delegate"]
    if spec.force_slot_when:
        cmd += ["--force-slot-when", spec.force_slot_when]
    if spec.force_intent_when:
        cmd += ["--force-intent-when", spec.force_intent_when]
    # P'-6.3 压力门：只在显式给了（>0）才透传 ⇒ 缺省命令逐字节不变。
    if float(spec.pressure_gate) > 0.0:
        cmd += ["--pressure-gate", f"{float(spec.pressure_gate):g}"]
    if int(spec.pressure_warmup) > 0:
        cmd += ["--pressure-warmup", str(int(spec.pressure_warmup))]
    if spec.kill_trace:
        cmd += ["--kill-trace"]
    # R2 事件 rung：课程 decision_events=True ⇒ 评估与训练同语义（train/deploy 不一致
    # 是 plan 点名的静默分裂；缺席 = 老行为，export 侧缺省 false）。
    if spec.decision_events:
        cmd += ["--decision-events"]
    # 决策周期 K：课程 decision_k ≠10 ⇒ 评估与训练同节奏（仅激活时透传，缺省逐字节不变）。
    if int(spec.decision_k) != 10:
        cmd += ["--decision-k", str(int(spec.decision_k))]
    # 评估/部署链推理规则：仅激活时透传（缺席 = 老行为，命令逐字节不变）。
    if spec.skip_steel_only_shots:
        cmd += ["--skip-steel-only-shots"]
    if spec.break_bricks_on_path:
        cmd += ["--break-bricks-on-path"]
    if spec.suppress_useless_fire:
        cmd += ["--suppress-useless-fire"]
    if spec.suppress_lead_miss_fire:
        cmd += ["--suppress-lead-miss-fire"]
    if spec.opening_connect:
        cmd += ["--opening-connect"]
    if spec.opening_all:
        cmd += ["--opening-all"]
    if spec.opening_move_only:
        cmd += ["--opening-move-only"]
    if spec.opening_stuck > 0:
        cmd += ["--opening-stuck", str(spec.opening_stuck)]
    if spec.replay_dir:
        cmd += ["--replay", spec.replay_dir]
    return cmd


def run_local_eval_game(spec: EvalGameSpec) -> dict:
    """本机直跑一局贪心评估（与节点 agent 同一 runner / 同一报告 schema）。

    权重必须传**派发时刻的冻结快照**而非 rl_path——主循环 PPO 写回会原地覆盖
    rl_path，本地局读错版本就是对账灾难。失败抛异常交 worker 回队/放弃；
    成功返回补齐 wver/mode 回显的 manifest（mode 戳在 agent 路径由 agent 盖，
    本地路径由这里盖——validate_eval_result 的对账项）。
    """
    spec.out_dir.mkdir(parents=True, exist_ok=True)
    cmd = eval_argv(spec)
    t0 = time.time()
    lab = game_watch.game_label(spec.stage, spec.seed)
    # 长驻池优先（§22.7）：与一次性同行径的 argv、同样的硬顶与告警口径；池没能服务（超时/
    # ERR/worker 死掉/没槽位…）就**当场回退**下面的 `run_eval_runner_capture` —— 只慢不错。
    pooled = None
    # ⚠ `--opening-connect` 必须**绕开长驻池**（2026-11-19 实测，用户报障）：池里的 worker
    #   是常驻进程，旗标在**启动那一刻**就固定了；`try_capture(cmd[1:])` 只把 argv 当任务参数转进去，
    #   后续任务新增的 `--opening-connect` **不会**改变已在跑的 worker 的行为。
    #   症状：同一批里有的局走了池（拿回"开"的结果）、有的走一次性（"关"），
    #   于是"带不带 flag"看起来时灵时不灵（S2020 20 局：17/20 不同、3 局却完全一样）。
    #   处置：只要本局带 opening_connect，就走下面的一次性 `run_eval_runner_capture`。
    # 另：`EVAL_POOL_DISABLE=1` 由一次性评估工具（tools/sim/eval-course-ckpt.ts）设置 ——
    # 那条链路是"逐任务语义"的（不同臂靠 flag 区分），**不能**复用任何常驻 worker。
    if spec.pool is not None and not spec.opening_connect and os.environ.get("EVAL_POOL_DISABLE") != "1":
        # `cmd[1:]`（去掉 bun 本身）：池的任务口径与 iter 腿逐字相同 —— 送进去的 argv 都以
        # **导出器脚本**开头（`[script, …args]`），池内部再去掉脚本路径把 args 写进 stdin。
        pooled = spec.pool.try_capture(
            cmd[1:],
            spec.timeout_sec,
            label=lab,
            attempt=spec.attempt,
            kind="eval",
            where=str(spec.out_dir),
        )
    if pooled is not None:
        _sec, lines = pooled
        proc: subprocess.CompletedProcess[str] = subprocess.CompletedProcess(
            cmd, 0, "\n".join(lines), ""
        )
    else:
        proc = run_eval_runner_capture(
            cmd,
            spec.timeout_sec,
            cwd=spec.cwd,
            label=lab,
            log_fn=spec.log_fn,
            kind="eval",
            attempt=spec.attempt,
        )
    if proc.returncode != 0:
        # 保真（plan/eval-gap-honesty D1）：头尾两段 + errno。旧的 `[-160:]` 只留栈尾，
        # 而 bun 把 `error: ENOENT … open '<path>'` 打在栈**前面** ⇒ errno 全丢。
        raise LocalEvalProcessError(
            proc.returncode, proc.stderr or "", proc.stdout or ""
        )
    # json.loads 返回 Any；_eval_report.json 契约固定为 dict。
    manifest: dict[str, Any] = json.loads(
        (Path(spec.out_dir) / "_eval_report.json").read_text(encoding="utf-8")
    )
    manifest.setdefault("wver", spec.wver)
    manifest["mode"] = "eval"
    manifest["elapsedSec"] = round(time.time() - t0, 1)
    return manifest


def eval_done_keys(
    eval_jsonl: Path,
    wver16: str,
    iter_filter: int | None = None,
    *,
    min_iter: int | None = None,
) -> set[tuple[int, int]]:
    """已评估账本：eval_log.jsonl 中同 wver 的 (stage,seed) 集（断点/重启不重评）。

    `iter_filter` 非 None 时只认该 iter 的逐局行——it0 基线（`BASELINE_EVAL_ITER`）
    用，并同时排除带 `source` 字段的行（B/C evalboard 行与 EvalDispatcher 行同册
    `event:"eval"`，若 B/C 批恰好评过 bc 权重，其行不得被当成基线已评估）。
    `min_iter` 非 None 时排除 int iter < min_iter 的行——A-eval 账本传 1：把 it0
    基线行挡在 A-eval 去重之外（账本互吞只防单方向 = 另一半漏洞）；缺 `iter`
    字段的旧行与同 wver 跨 iter 复用（零梯度轮 args.out 未变 → 下轮免重评）照旧保留。
    """
    out: set[tuple[int, int]] = set()
    try:
        if eval_jsonl.exists():
            for line in eval_jsonl.read_text(encoding="utf-8").splitlines():
                if not line.strip():
                    continue
                try:
                    r = json.loads(line)
                except json.JSONDecodeError:
                    continue
                if not isinstance(r, dict) or r.get("event") != "eval":
                    continue
                if r.get("wver") != wver16:
                    continue
                if iter_filter is not None:
                    if r.get("iter") != iter_filter:
                        continue
                    if "source" in r:
                        continue
                if min_iter is not None:
                    it_v = r.get("iter")
                    if isinstance(it_v, int) and it_v < min_iter:
                        continue
                try:
                    out.add((int(r["stage"]), int(r["seed"])))
                except (KeyError, TypeError, ValueError):
                    continue
    except OSError:
        pass
    return out


def _as_number(v: object) -> float | None:
    """数值读取（`bool` 不算数——它也是 int 的子类，`games=True` 是脏数据不是 1）；
    非数值 → None（unknown，不伪装成 0）。"""
    if isinstance(v, (int, float)) and not isinstance(v, bool):
        return float(v)
    return None


def _baseline_summary_rows(eval_jsonl: Path, wver16: str) -> list[dict]:
    """账本里同 wver 的全部 `iter=0` `eval_summary` 行（行序 = 追加序，末条 = 最新读数）。"""
    rows: list[dict] = []
    try:
        if eval_jsonl.exists():
            for line in eval_jsonl.read_text(encoding="utf-8").splitlines():
                if not line.strip():
                    continue
                try:
                    r = json.loads(line)
                except json.JSONDecodeError:
                    continue
                if (
                    isinstance(r, dict)
                    and r.get("event") == "eval_summary"
                    and r.get("iter") == BASELINE_EVAL_ITER
                    and r.get("wver") == wver16
                ):
                    rows.append(r)
    except OSError:
        pass
    return rows


def baseline_summary_landed_at(eval_jsonl: Path, wver16: str) -> bool:
    """it0 基线是否已落账（**直接给账本路径**；intent 的 eval_log 在课程根目录）。"""
    return bool(_baseline_summary_rows(eval_jsonl, wver16))


def baseline_summary_landed(traj_dir: Path, wver16: str) -> bool:
    """it0 基线是否已落账：eval_log.jsonl 里存在**同权重指纹**的 `iter=0` summary 行。

    主循环据此决定是否（重）派基线——落账即停，未落账（进程首派、节点瞬时全挂
    被跳过、bc 换文件）每轮重试，账本去重让重试天然只补缺口。按 wver 匹配：bc
    换文件后旧基线不算数，控制台合成行取的也是最后一条 it0 summary。

    ⚠ 它只判「行在不在」：`games=0 / dropped=200`（节点全挂那一轮照样会写 summary）
    也算落账 ⇒ 「缺口大到不算落账」是另一条判据 `baseline_needs_retry`（2026-10-08）。
    """
    return baseline_summary_landed_at(traj_dir.parent / "eval_log.jsonl", wver16)


def baseline_needs_retry(
    eval_jsonl: Path,
    wver16: str,
    *,
    drop_frac_max: float = BASELINE_DROP_FRAC_MAX,
    retry_max: int = BASELINE_RETRY_MAX,
) -> bool:
    """同 wver 的 it0 summary 已存在，但**缺口大到不算落账** ⇒ 应当重派（纯函数）。

    为什么需要它（plan/eval-baseline-undispatched §2 P1-1，2026-10-08）：旧判据「summary
    带 dropped 也算落账」是为了不因**噪声**无限重跑失败局（2026-09-13 评审）——但 it0 实测
    `games=105 / dropped=95`（47.5%）也会被它判成落账 ⇒ 基线从此永不补派。本函数只把
    「结构性大缺口」从「噪声」里分出来，阈值不追求最优。

    收的是**账本文件路径**（不是 `traj_dir` —— `baseline_summary_landed` 收 traj_dir 是
    历史契约，别把两个签名混着用）。判据四条（全写死）：

    ① 没有同 wver 的 it0 summary ⇒ False（这是**首派**，不是重派）；
    ② 已写行数 > `retry_max` ⇒ False（预算用尽 ⇒ 收敛保证；行数是账本导出量，跨重启成立）；
    ③ `games`/`dropped` 缺失或非数（§61（2026-10-02）之前的旧课没有 `dropped`）
       ⇒ False ——「缺字段 = unknown」，不给老课引入新的重派行为；
    ④ 否则看**最后一条**读数（与 `_read_summary` 同口径：行序 = 追加序，最新为准）：
       `games <= 0` ⇒ True（一局都没落账 = 节点全挂，比 2% 硬）；
       `frac = dropped / (games + dropped) > drop_frac_max` ⇒ True；
       `games + dropped == 0` ⇒ False（无信息）。
    """
    rows = _baseline_summary_rows(eval_jsonl, wver16)
    if not rows:
        return False
    if len(rows) > retry_max:
        return False
    games_v = _as_number(rows[-1].get("games"))
    dropped_v = _as_number(rows[-1].get("dropped"))
    if games_v is None or dropped_v is None:
        return False
    if games_v + dropped_v <= 0:
        return False
    if games_v <= 0:
        return True
    return dropped_v / (games_v + dropped_v) > drop_frac_max


