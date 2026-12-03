"""biz/course_modes —— 课程键的唯一账本 + 按 mode 的能力矩阵（2026-11-30）。

**问题**：`CourseConfig` 有 74 个字段，但「这门课写了这个键，谁来读」只散在注释里 ⇒ 三类
静默失效反复出现：① **同效异名**（`kickstart_init` 在 args 里叫 `kickstart_kl`）；
② **近名异义**（`seed_rotate` 每轮每关几局 vs `paired_rotate_seed` 配对种子基址）；
③ **写了没有读者**（实测顶层 `ent_coef` 有 33 份课程在写，运行时一个读点都没有）。
前两类的修复 = 键→目的地收成一张表；第三类 = 加载期点名/拒课，不靠人评审。

**本模块的全部内容**：

* `COURSE_KEYS` —— 74 行，`课程键 → argparse dest + 类别`。`CourseConfig.flat_overrides()`
  只从这里生成（**禁止**再手写第二份映射表，那是历史漂移源 `ent_break`/`paired_rotate_seed`）。
* `DEAD_KEY_MESSAGES` / `dead_key_warnings` —— 无读者的键（保留字段只为 `extra="forbid"`
  下存量课程仍能解析；删字段 = 全部拒启，剃课程键 = 抖 `course_fp`）。
* `MODE_FORBIDDEN` —— mode → {键: 为什么该 mode 没有读点}。**只收有证据的键**：每条都写了
  读点在哪个文件、或缺哪条链；没审计过的键不进来（宁可漏拦，不误拒 393 份存量课）。
* `MODE_PROFILES` —— 每 mode 一行 `ModeProfile`（动作空间 / 奖励种类 / 采样种类 / 禁写集 /
  eval 读方 / 可否开课）。新增 NN 模型 = 加一行 profile，**不**加 `CourseConfig` 字段。

**分层**：纯数据 + 纯函数（stdlib only）。`biz/course_spec` 依赖本模块，反向 import 禁止
（会成环）。`capability_errors` 只吃「mode + 显式写了的键集合」，不认模型类型 ⇒
`tools/course_lint.py` 对**还没构造成功**的课程文件跑的是同一套判据。

**被否决**：① 每个 mode 一份 `CourseConfig`（一份 schema 变三份漂移）；② v6 嵌套文件格式
（改字节 = 抖 `course_fp`，而它是语料血缘 / D14 去重键）；③ 把 mode 差异全写成散落的
`model_validator`（今天已有 4 处，读不到全貌，也复用于 lint）。
"""

from __future__ import annotations

from collections.abc import Iterable
from dataclasses import dataclass
from typing import Literal

__all__ = [
    "COURSE_KEYS",
    "DEAD_KEY_MESSAGES",
    "MODES",
    "MODE_DEFAULTS",
    "MODE_FORBIDDEN",
    "MODE_PROFILES",
    "CourseKey",
    "ModeProfile",
    "applied_defaults",
    "capability_errors",
    "profile_for",
]

#: 四种 mode。与 `CourseConfig.mode` 的 `Literal` **同集**（`test_course_modes` 双向钉住：
#: 加 mode 忘了加 profile / 加 profile 忘了加 Literal 都会红）。
MODES: frozenset[str] = frozenset({"per-tick", "intent", "goal", "option-low"})

#: 键的类别。`arg` 标量直接写 args · `arg_special` 写 args 但要折叠/加 guard（见
#: `CourseConfig.flat_overrides` 的专门代码段）· `block` 嵌套块由读方从课程对象取 ·
#: `loader` 在 `course_resolve.apply_level_file` 里就已消费掉 · `meta` 课程身份 ·
#: `dead` 无读者（只告警）。
KeyKind = Literal["arg", "arg_special", "block", "loader", "meta", "dead"]


@dataclass(frozen=True)
class CourseKey:
    """一个课程键的「目的地 + 类别」。

    `dest is None` ⇔ **不进 args**：此时必须写清 `note`（为什么），`test_course_modes`
    对缺 note 的哑行直接红——留白就是下一个静默键。
    """

    dest: str | None
    kind: KeyKind
    note: str = ""


#: 课程键账本（**秩序 = `CourseConfig` 字段声明序**，`test_course_modes` 钉住这个一致性）。
#: ⚠ 加课程字段 = 在这张表加一行 + 在 `course_spec` 加字段，两处同时改；只加字段不加行
#: ⇒ `test_course_modes` 红（否则新字段会静默地永不进 args，正是 `ent_coef` 的下场）。
COURSE_KEYS: dict[str, CourseKey] = {
    "version": CourseKey(None, "meta", "课程格式版本号（`load_course` 读；不进 args）"),
    "name": CourseKey(None, "meta", "课程身份（distribution 上报 / 账本分桶用；不进 args）"),
    "mode": CourseKey("mode", "arg"),
    "intent_target": CourseKey("intent_target", "arg"),
    "level": CourseKey(None, "loader", "关卡引用：stages/difficulty/player 由 levels/*.jsonc 注入"),
    "stages": CourseKey("stages", "arg_special", "str 规格或自定义关 list，折叠成 2000+i 范围串"),
    "difficulty": CourseKey("difficulty", "arg"),
    "max_ticks": CourseKey("max_ticks", "arg"),
    "seed_rotate": CourseKey("seed_rotate", "arg"),
    "paired_rotate_seed": CourseKey("rotate_seed", "arg", "异名：课程键 ≠ argparse dest"),
    "target_transitions": CourseKey("target_transitions", "arg"),
    "est_samples_per_game": CourseKey(None, "dead", "局均 samples 已退回盘上历史派生（临时量）"),
    "max_games_per_stage": CourseKey("max_games_per_stage", "arg"),
    "rotation_mode": CourseKey("rotation_mode", "arg"),
    "rotation_per_it": CourseKey("rotation_per_it", "arg"),
    "rotation_pinned": CourseKey("rotation_pinned", "arg"),
    "autonomous_cloud_overrides": CourseKey(
        None, "block", "云端按 device 选采样档，只在 remote/plan_run 读；刻意不进 args"
    ),
    "seeds": CourseKey("seeds", "arg"),
    "stage_select": CourseKey(None, "loader", "1-based 挑关；`_apply_level` 消费后 pop"),
    "enemies": CourseKey(None, "loader", "敌数覆盖；`_apply_level` 写回每个 stage 的 count 后 pop"),
    "lives": CourseKey(None, "loader", "命数覆盖；`_apply_level` 写回 player.lives 后 pop"),
    "star": CourseKey(None, "loader", "星级覆盖；`_apply_level` 写回 player.level 后 pop"),
    "player": CourseKey(
        None, "loader", "由关卡文件/覆盖键注入；进 args 走 lives_override / player_level 两条"
    ),
    "dodge": CourseKey("dodge", "arg"),
    "decision_events": CourseKey("decision_events", "arg"),
    "opening_connect": CourseKey("opening_connect", "arg", "只被 eval 面读（rollout 不读）"),
    "decision_k": CourseKey("decision_k", "arg"),
    "inference_rules": CourseKey(
        None, "block", "eval/部署面规则：`apply_course` 单独展开，刻意不进 flat_overrides"
    ),
    "state_init": CourseKey("state_init", "arg_special", "嵌套块 → dict（读方只要 JSON）"),
    "greedy_quota": CourseKey("greedy_quota", "arg_special", "嵌套块 → dict"),
    "reward": CourseKey(None, "block", "奖励块由 run_rl/奖励编译读课程对象（不是 args 标量）"),
    "bc": CourseKey("bc", "arg"),
    "option_weights": CourseKey(
        "option_weights", "arg", "P′-4c option-low 的上层 option 策略权重（只被该 mode 的 rollout 命令读）"
    ),
    "freeze": CourseKey("freeze", "arg_special", "list → list（pydantic 容器不可直接进 args）"),
    "freeze_heads": CourseKey("freeze_heads", "arg_special", "list → list"),
    "lr": CourseKey("lr", "arg"),
    "epochs": CourseKey("epochs", "arg"),
    "mb": CourseKey("mb", "arg"),
    "normalize_ret": CourseKey("normalize_ret", "arg"),
    "kickstart_ref": CourseKey("kickstart_ref", "arg"),
    "kickstart_init": CourseKey("kickstart_kl", "arg", "异名：课程键 ≠ argparse dest"),
    "kickstart_decay": CourseKey("kickstart_decay", "arg"),
    "kickstart_burn": CourseKey(
        "kickstart_burn", "arg_special", "止损块 → dict（restart-only 冻结面）"
    ),
    "paired_kill": CourseKey("paired_kill", "arg_special", "配对击杀块 → dict"),
    "demo_bank": CourseKey("demo_bank", "arg"),
    "demo_bc_coef": CourseKey("demo_bc_coef", "arg"),
    "demo_per_mb": CourseKey("demo_per_mb", "arg"),
    "value_anchor": CourseKey("value_anchor", "arg"),
    "gamma": CourseKey("gamma", "arg"),
    "lam": CourseKey("lam", "arg"),
    "clip_eps": CourseKey(None, "dead", "无读点：per-tick 用 ppo_schedule 段，intent 用模块常量"),
    "vf_coef": CourseKey(None, "dead", "无读点（同上）"),
    "ent_coef": CourseKey(
        None, "dead", "无读点：per-tick 用 ppo_schedule.ent_coef，intent 固定 0.08"
    ),
    "max_grad_norm": CourseKey(None, "dead", "无读点（同上）"),
    "ppo_schedule": CourseKey(None, "block", "逐段 lr/mb/kl_coef 由 loop_steps 解析后写 args.*"),
    "ent_break": CourseKey("ent_break", "arg"),
    "ent_break_consec": CourseKey("ent_break_consec", "arg"),
    "ent_break_max_winrate": CourseKey("ent_break_max_winrate", "arg"),
    "breakers_off": CourseKey("breakers_off", "arg"),
    "corpus_fmt": CourseKey("corpus_fmt", "arg"),
    "ppo_loader": CourseKey("ppo_loader", "arg"),
    "gates": CourseKey(None, "block", "跨课门由 gate_check/cluster 读课程对象；不是 args 标量"),
    "iters": CourseKey("iters", "arg"),
    "max_hours": CourseKey("max_hours", "arg"),
    "workers": CourseKey(None, "dead", "机器级并发键：并发由 rl-config / 节点核数决定"),
    "warmup_iters": CourseKey("warmup_iters", "arg"),
    "stream": CourseKey("stream", "arg"),
    "keep_iters": CourseKey("keep_iters", "arg"),
    "out": CourseKey("out", "arg"),
    "traj": CourseKey("traj", "arg"),
    "backup_dir": CourseKey("backup_dir", "arg_special", "空串不覆盖（args 由 rl-config 兜）"),
    "backup_prefix": CourseKey("backup_prefix", "arg_special", "空串不覆盖"),
    "eval_stages": CourseKey("eval_stages", "arg"),
    "eval_games_per_stage": CourseKey(
        "eval_games_per_stage", "arg", "每关评估局数（canonical；`--eval-seeds` 是它的 CLI 别名）"
    ),
    "eval_every": CourseKey("eval_every", "arg"),
}

#: 已无读者的课程键 → 开课时的告警文案。**只告警不拒课**：这些键在存量文件里存在，
#: 拒课等于让存量课全部开不了；真正的契约由 `MODE_FORBIDDEN` 承担（新写的键要拒就拒）。
DEAD_KEY_MESSAGES: dict[str, str] = {
    "workers": (
        "[course] 课程里的 workers 已无读者：并发由机器侧决定"
        "（rl-config rl.workers / courses.<课>.workers / 节点核数）"
    ),
    "est_samples_per_game": (
        "[course] 课程里的 est_samples_per_game 已无读者：局均 samples 由盘上历史派生"
        "（首轮无历史 = 无估计 ⇒ 按宽度满铺 / 初批每关 1 局），不再需要课程声明"
    ),
    "ent_coef": (
        "[course] 顶层 ent_coef 已无读者：per-tick 的熵系数走 ppo_schedule 段"
        '（`{"until_iter": …, "ent_coef": …}`），intent 固定 0.08 —— 这个顶层数一个读点都没有'
    ),
    "clip_eps": "[course] 顶层 clip_eps 已无读者：per-tick 走 ppo_schedule / 引擎常量，intent 用模块常量",
    "vf_coef": "[course] 顶层 vf_coef 已无读者（同 clip_eps）",
    "max_grad_norm": "[course] 顶层 max_grad_norm 已无读者（同 clip_eps）",
}


#: mode → {显式写了就该拒的键: 为什么该 mode 没有读点}。
#: **判据不是「这键像 per-tick 的」而是「该 mode 的执行链上找不到读点」**：每条都点名了
#: 缺哪条链；`opening_connect` / `decision_*` / `corpus_fmt` / `dodge` 虽然训练 rollout
#: 不读，但 **eval 面读**（`worker/eval_exec.py` · `worker/eval_local.py` ·
#: `trainer/queue_worker.py`）⇒ 故意**不**在禁写集里（它们对评估仍然生效）。
MODE_FORBIDDEN: dict[str, dict[str, str]] = {
    "intent": {
        "target_transitions": (
            "intent 的采样是 `seed_rotate`（每轮每关几局）；按样本量的动态采集链只在 per-tick"
            "（trainer/loop_export.py 的 volume 块有 mode 门）"
        ),
        "max_games_per_stage": "intent 没有按 stage 的配额/硬顶链（那套在 per-tick 的 volume 配额里）",
        "rotation_mode": "逐轮窗口的配额分母是 per-tick 专属的 target_transitions",
        "rotation_per_it": "同上（窗口只服务 per-tick 动态采集）",
        "rotation_pinned": "同上（窗口只服务 per-tick 动态采集）",
        "autonomous_cloud_overrides": "云端采样档解的是 per-tick 的 target/窗口计划",
        "state_init": (
            "起始分布快照只注入 per-tick 的 rollout（worker/cmd.py 的 argv_init_for 在"
            " per-tick 分支；export-intent-rollout.ts 不接受 --init-snapshot）"
        ),
        "reward": (
            "intent 不编译 reward_fn（remote/train_common.py 跳过奖励编译），奖励由 exporter 侧"
            "产出 —— 写了只污染 formula_hash，不影响训练"
        ),
        "demo_bank": "intent 训练核没有 demo 混 batch（remote/train_common.py 拒收）",
        "demo_bc_coef": "同 demo_bank（intent 训练核拒收）",
        "demo_per_mb": "同 demo_bank（intent 训练核拒收）",
        "value_anchor": "intent 训练核没有 value 门控牵引（HeadUpdateSpec 无此字段，拒收）",
    },
    #: per-tick 的 mode 专属闸住在 `CourseConfig._intent_target_requires_intent_mode`
    #: （`intent_target=defense` ⇒ 拒），这里不重复一份。
    "per-tick": {},
    #: goal 整体不可开课（`run_rl` 入口冻结：无远端 PPO 实现）⇒ 没有「写了不生效」的问题，
    #: 只有 `ModeProfile.enabled=False`；详见 `MODE_PROFILES["goal"]`。
    "goal": {},
    #: P′-4c：option-low 的本机 smoke 腿（`worker/scripts/run_option_low_pilot.py`），
    #: 常驻训练/远端 PPO/eval 都还没接线 ⇒ 下列键在本 mode 的执行链上**没有读点**。
    "option-low": {
        "target_transitions": "pilot 按 seed_rotate/CLI 固定局数采集（无 volume 窗口）",
        "max_games_per_stage": "pilot 没有按 stage 的配额/硬顶链",
        "rotation_mode": "pilot 无逐轮窗口（那套在 per-tick 的 volume 配额里）",
        "rotation_per_it": "同上（窗口只服务 per-tick 动态采集）",
        "rotation_pinned": "同上（窗口只服务 per-tick 动态采集）",
        "autonomous_cloud_overrides": "pilot 不派云端采样档",
        "state_init": "option-low exporter 不接受 --init-snapshot",
        "demo_bank": "option-low PPO 没有 demo 混 batch",
        "demo_bc_coef": "同 demo_bank",
        "demo_per_mb": "同 demo_bank",
        "value_anchor": "option-low PPO 没有 value 门控牵引",
        "ppo_schedule": "远端 option-low PPO 只读课程顶层 lr/epochs/mb（无逐段 schedule）",
        "kickstart_ref": "option-low PPO 不建 ref 模型（无 kickstarting KL）",
        "kickstart_init": "同 kickstart_ref",
        "kickstart_decay": "同 kickstart_ref",
        "kickstart_burn": "同 kickstart_ref",
        "freeze": "option-low 无逐层冻结链",
        "freeze_heads": "同 freeze",
        "dodge": "低层由 option-low head 代替 L0 闪避（无 dodge 分支）",
        "decision_events": "option-low 每 tick 决策（无事件决策门）",
        "decision_k": "option-low 每 tick 决策（无 K 窗口）",
        "opening_connect": "option-low exporter 不做开场接管",
        "ppo_loader": "option-low 固定 eager 装载",
        "gates": "option-low 不跑跨课门",
        "breakers_off": "option-low 不跑常驻熔断器",
        "ent_break": "option-low 不跑常驻熔断器",
        "ent_break_consec": "同 ent_break",
        "ent_break_max_winrate": "同 ent_break",
        "eval_stages": "option-low 的干净评估走 eval-option-low-gate.ts（不是 m1 的 stage 语料）",
        "eval_games_per_stage": "同 eval_stages（G3 用 700 局配对）",
    },
}


@dataclass(frozen=True)
class ModeProfile:
    """一个 mode 的能力声明。**新增 NN 模型 = 加一行这个，不改 `CourseConfig`。**

    `forbidden` 只是 `MODE_FORBIDDEN[mode]` 的键集（重复放一份是为了让 profile 自洽可打印：
    lint / 控制台 / 文档都从同一行读）。
    """

    name: str
    #: 动作空间粒度（文档 + 校验用）：atomic（每拍 move/fire/hold）· macro（意图步）· goal（承诺步）
    action_space: str
    #: 该 mode 认的奖励来源：`formula`（课程公式编译）/ `exporter`（导出器侧算好）
    reward_kinds: frozenset[str]
    #: 采样策略：`fixed`（seed_rotate 固定局数）/ `volume`（target_transitions + 窗口）
    sampling_kinds: frozenset[str]
    #: 显式写了就拒课的键（= `MODE_FORBIDDEN[name]` 的键集）
    forbidden: frozenset[str]
    #: 干净评估的执行链：`dispatch`（A 池 eval_dispatch）· `m1`（eval_m1 整批）
    eval_reader: Literal["dispatch", "m1"]
    #: 远端 Paddle 训练核是否有这个 mode 的双生实现
    paddle_supported: bool
    #: 能否开课（False = 入口冻结：实现保留、响亮拒启）
    enabled: bool
    note: str = ""


MODE_PROFILES: dict[str, ModeProfile] = {
    "per-tick": ModeProfile(
        name="per-tick",
        action_space="atomic",
        reward_kinds=frozenset({"formula"}),
        sampling_kinds=frozenset({"fixed", "volume"}),
        forbidden=frozenset(MODE_FORBIDDEN["per-tick"]),
        eval_reader="dispatch",
        paddle_supported=True,
        enabled=True,
        note="每拍决策（move/fire/hold）；奖励由课程公式编译，采样支持 volume + 逐轮窗口",
    ),
    "intent": ModeProfile(
        name="intent",
        action_space="macro",
        reward_kinds=frozenset({"exporter"}),
        sampling_kinds=frozenset({"fixed"}),
        forbidden=frozenset(MODE_FORBIDDEN["intent"]),
        eval_reader="m1",
        paddle_supported=True,
        enabled=True,
        note="意图步 semi-MDP（replan 30）；奖励由 exporter 产出，采样只走 seed_rotate",
    ),
    "goal": ModeProfile(
        name="goal",
        action_space="goal",
        reward_kinds=frozenset({"exporter", "formula"}),
        sampling_kinds=frozenset({"fixed"}),
        forbidden=frozenset(MODE_FORBIDDEN["goal"]),
        eval_reader="m1",
        paddle_supported=False,
        enabled=False,
        note="承诺步；`run_rl` 入口冻结（无远端 PPO 实现）——盘上 0 门课程在用",
    ),
    "option-low": ModeProfile(
        name="option-low",
        action_space="joint24",
        reward_kinds=frozenset({"formula"}),
        sampling_kinds=frozenset({"fixed"}),
        forbidden=frozenset(MODE_FORBIDDEN["option-low"]),
        eval_reader="m1",
        paddle_supported=True,
        enabled=True,
        note=(
            "P′-4c 每 tick 24 联合动作（hold2×move4×fire3）+ 显式混合物 μ；"
            "远端 Paddle PPO 已接线（2026-12-01 G3）；干净评估走 eval-option-low-gate"
        ),
    ),
}


#: mode 专属缺省：**只列与全局 argparse / rl-config 缺省不同**的那几项。
#: 为什么 per-tick 是空表：CLI 缺省本来就是 per-tick 口径（`lr=3e-4` / `normalize_ret=0`），
#: 再列一遍只会让「rl-config 里显式配的值」被无谓覆盖。
#: 为什么 intent 要列：这两个数不补，课程没写时就会静默地用 per-tick 口径
#: （1e-4 → 3e-4 是三倍学习率；`normalize_ret` 关掉是另一套 value 目标）——
#: 「跑起来了但不是那个实验」的最便宜形态。
#: ⚠ `ent_coef` **不在这张表里**：intent 的熵系数是模块常量 0.08，而顶层 `ent_coef`
#: 键本身无读点（见 `DEAD_KEY_MESSAGES`）——补一个缺省只会把一个死 dest 复活。
#: `eval_games_per_stage=10`（intent/goal，2026-12-03 P-A.3）：课程不写时，云机 A 层
#: 读到的是 `CourseConfig` 的 0 ⇒ 静默 disabled（2026-12-01 事故丢 4 个评估点）；本机
#: 合名后是 parser 的 2 ⇒ 350 局/点变 70。10 = 350 局/点，是这 5 门课的注释、
#: `--eval-seeds` 历史缺省与 `RLConfig` 缺省三者一致的数。**显式写 0 仍然关**。
MODE_DEFAULTS: dict[str, dict[str, object]] = {
    "per-tick": {},
    "intent": {"lr": 1e-4, "normalize_ret": 1, "eval_games_per_stage": 10},
    "goal": {"eval_games_per_stage": 10},
    "option-low": {"lr": 1e-4, "normalize_ret": 1},
}


def applied_defaults(mode: str, explicit: frozenset[str] | set[str]) -> dict[str, object]:
    """课程**没写**的 mode 专属缺省（`explicit` = `CourseConfig.model_fields_set`）。

    返回值只服务 `worker.config.apply_course` 的 setattr（运行时口径），**不进**
    `flat_overrides()`：那一张的语义是「课程显式写了什么」，掺进缺省就分不清
    「课里写的」与「mode 给的」，`course_fp` / 热加载 / 对账全部跟着糊。
    优先级：课程显式 > mode 缺省 > rl-config/argparse。未 mode ⇒ 空表（拒课另有人管）。
    """
    return {k: v for k, v in MODE_DEFAULTS.get(str(mode), {}).items() if k not in explicit}


def profile_for(mode: str) -> ModeProfile:
    """mode → profile；未知 mode **响亮拒**（不猜、不回落 per-tick）。"""
    prof = MODE_PROFILES.get(str(mode))
    if prof is None:
        raise ValueError(_unknown_mode_msg(mode))
    return prof


def capability_errors(mode: str, keys: Iterable[str], *, name: str = "unnamed") -> list[str]:
    """该 mode 不读的键被显式写了 ⇒ 返回拒课文案（没有 ⇒ 空表）。

    `keys` 传「课程里**显式写了**的键」（`CourseConfig.model_fields_set` 或 lint 侧的原始
    dict 键）：缺省值不判——缺省由 CLI/rl-config 兜，不属于「写了不生效」。
    消息按键名排序，保证同一份课程每次报同一行（日志可 diff）。
    """
    table = MODE_FORBIDDEN.get(str(mode))
    if table is None:
        return [f"课程 '{name}': {_unknown_mode_msg(mode)}"]
    return [
        f"课程 '{name}': mode={mode} 不读 `{k}` —— {table[k]}；删掉这个键，或换一个真读它的 mode"
        for k in sorted(set(keys) & set(table))
    ]


def _unknown_mode_msg(mode: str) -> str:
    """未知 mode 的文案（与 `profile_for` 同一句，抽出复用）。"""
    return (
        f"未知 mode={mode!r}（已知：{sorted(MODE_PROFILES)}）——"
        "新增 mode 必须在 biz/course_modes.py 加一行 ModeProfile"
    )
