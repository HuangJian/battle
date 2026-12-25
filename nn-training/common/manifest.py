"""common/manifest —— **job manifest 的契约**：声明什么、怎么校验、怎么指纹（S5 第九刀，2026-09-27）。

从 `common/protocol.py` 整块搬出（**逐字节不动**）。这里是「一份 job 的规格」的唯一实现：

* **词汇**：`PROTO`（协议版本）· 角色 `ROLE_OFFLINE`/`ROLE_ONLINE`/`ROLES`/`ROLE_FIELD`
  （`manifest.role` 的合法值域，与请求方角色两处共用）· `MANIFEST_KINDS`（kind 全集）·
  `KIND_ROLES`（kind → 归属角色，**唯一**映射）+ `role_of`（manifest.role 优先、kind 兜底）；
* **schema**：`MANIFEST_REQUIRED`（必填，缺失 fail fast）· `MANIFEST_OPTIONAL_DEFAULTS` ·
  `MANIFEST_BC_EXEMPT`/`MANIFEST_BC_EXTRA` · `MANIFEST_ITER_EXTRA`/`MANIFEST_RUN_EXTRA`
  + `normalize_manifest`（校验 + 归一化）；
* **产物契约**：`ROLLOUT_SCRIPT`/`EVAL_SCRIPT`/`ROLLOUT_SCRIPTS`（TS 导出器路径 = TS↔Python 的产物契约）·
  `ITER_OUT_REL`/`ITER_NODE_LABEL` · `PLAN_NAME`/`PLAN_PROTO` · `RUN_NODE_LABEL`/`RUN_SEGMENT_DEFAULT_ITERS`；
* **rollout 规格与语料指纹**：`validate_rollout_spec`（argv 白名单 / 相对路径不越界）·
  `shard_name`/`parse_shard_name` · `data_fp_entries`/`data_fp`/`d14_corpus_match`（数据集身份）·
  `iter_declared_entries`/`iter_expected_data_fp`。

**为什么单独成家**：这是「这份活**要什么**」——声明面与校验面；与「字节怎么编解码」（`wire_codec`）、
「这份活是谁」（`job_identity`）、「语料怎么打包」（`payload`）、「结果合不合法」（`protocol.validate_result`）
都是不同的所有者。读者要加一个 manifest 字段 / 一种 kind，只需看这一个文件。

⚠ **角色词汇只搬了「值域」**：`ROLE_OFFLINE`/`ROLE_ONLINE`/`ROLES`/`ROLE_FIELD` 住这里（它们是
`manifest.role` 的词）；`ROLE_HEADER`/`ROLE_HEADER_VALUE`（HTTP 头名）与 `role_from_header`（会话角色解析）
仍住 `protocol`——那是**请求头**面，不是 manifest。

依赖面 = stdlib（`hashlib` / `json` / `os` / `re` / `collections.abc` / `pathlib`）+ `common.errors`
+ **`pydantic`**（2026-11-18，B5：manifest 来自网络，要字段级错误——`Manifest` 模型是校验的唯一
实现，`normalize_manifest` 只做包装；L0 的第三方例外**只有它**，见 `common/__init__` 层契约①）。
**不** import `common.protocol`（无环）。`common/protocol.py` 保留 `X as X` 门面 ⇒ 历史 import 一行不改。
"""

from __future__ import annotations

import hashlib
import json
import os
import re
from collections.abc import Mapping, Sequence
from pathlib import Path
from typing import Annotated, cast

from pydantic import BaseModel, ConfigDict, Field, ValidationError, model_validator

from common.errors import ProtocolError

PROTO = 1  # 协议版本：未知字段忽略，缺失必填 fail fast（D1）

ROLE_OFFLINE = "offline"
ROLE_ONLINE = "online"
#: 两个角色（`manifest.role` 与请求方角色的合法值域，两处共用）。
ROLES: tuple[str, ...] = (ROLE_ONLINE, ROLE_OFFLINE)
#: job manifest 里的归属键名。
ROLE_FIELD = "role"

#: manifest 必填字段（附录 A；缺失任一 → 校验失败）
MANIFEST_REQUIRED = (
    "proto",
    "runId",
    "it",
    "job_id",
    "commit",
    "code_sha256",  # Python 源码 zip sha256（hub 启动时打包，替代 git 同步）
    "course",  # 课程 jsonc 全文快照（reward_spec 重建输入，D6）
    "course_fp",  # 课程文件 sha256（语料血缘，D14）
    "reward_formula",
    "formula_hash",
    "metrics_version",
    "gamma",
    "lam",
    "mode",
    "seed",  # per-job numpy 种子 = hash(runId,it,init_weights_fp)（D5）
    "epochs",
    "mb",
    "lr",
    "init_weights_fp",
    "data_fp",
    "payload_sha256",
)
#: kind=bc（行为克隆 job）免除的 PPO 专有必填（BC 无 reward/γ/λ 语义）；
#: 追加必填 `arch`（bc|student）。plan/bc-cloud-integration.plan.md §1。
MANIFEST_BC_EXEMPT: tuple[str, ...] = (
    "reward_formula",
    "formula_hash",
    "metrics_version",
    "gamma",
    "lam",
)
MANIFEST_BC_EXTRA: tuple[str, ...] = ("arch",)
#: 任务类型（2026-09-13 BC 整合）：缺省 "ppo" = 既有 per-tick PPO job（wire 兼容——
#: 旧 hub 产出的 manifest 无此键，一律按 ppo 校验）。"bc" = 行为克隆 job（语料 npy
#: shard 进 payload，云端跑 train/bc.py，回传 BC 权重；无 reward/γ/λ 语义）。
#: plan/bc-cloud-integration.plan.md §1。
MANIFEST_OPTIONAL_DEFAULTS: dict[str, object] = {
    "kind": "ppo",
    "kl_coef": 0.0,
    "kl_cap": None,  # None = 不覆盖，由 policy.streamKlCap 决定
    "ent_coef": None,  # 2026-09-11：None = 用引擎常量 ENT_COEF（0.01）；0.0 是合法值
    "adv_norm": "auto",
    "normalize_ret": False,  # R5：ret 归一；缺失（旧 hub）= 关
    "kickstart_kl": 0.0,  # §363：BC 缰绳系数（已衰减）；0 = 关
    "ref_weights_b64": "",  # §363：BC ref 权重 base64；空 = 无
    "ref_weights_fp": "",  # §363：上者 sha256（有字节时必对上）
    "shuffle": True,
    # P3（plan/replay-corpus.plan.md D6）：PPO 语料装载器。旧 hub 产出的 manifest
    # 没有这个键 ⇒ 默认 eager（逐字节旧行为）；lazy 由发布端显式写入。
    "ppo_loader": "eager",
    "schedule_raw": [],  # ppo_schedule 解析前原始表（审计）
    "opt_init": "",  # base64 tar（model/opt/numpy RNG）；空 = 无（首轮）
    # 严格样本量配额（target_transitions 路线）：训练侧逐关只收前 ceil(target/关数) 步。
    # 0 = 历史行为（全收）；缺失（旧 hub 产出的 manifest）= 0 ⇒ wire 兼容。
    "per_stage_quota": 0,
    # ---- M2（plan/remote-wire-remediation §4.2）内容寻址 blob ----
    #: raw（编码前）opt tar 的 sha256。有它时 `opt_init` 可为空——节点按 sha 去
    #: blob_cache 取，未命中才下载。**必须进 OPTIONAL**（wire 兼容红线：缺失必填会
    #: 把旧 hub/旧 worker 的 job 全部拒收）。
    "opt_sha": "",
    #: raw ref 权重的 sha256（= ref_weights_fp；同义别名，便于按名寻址）。
    "ref_sha": "",
    #: raw 字节数（预检/日志；0 = 未知）。
    "opt_bytes": 0,
    "ref_bytes": 0,
    # ---- demo 混 batch（x20 后续）：demo bank 内容寻址 + BC 系数 ----
    #: demo bank npz 的 sha256；空 = 关（worker 走 getattr 缺省，老行为）。
    "demo_sha": "",
    #: demo BC 辅 loss 系数；0.0 = 关。
    "demo_bc_coef": 0.0,
    #: 每 PPO minibatch 步抽的 demo 样本数；0 = 关。
    "demo_per_mb": 0,
    #: 本轮是否走瘦身路径（审计/A-B；False = 内联老字段，逐字节回到旧行为）。
    "slim": False,
}

# ------------------------------------------------------------------ 归属（role）
# job 的「该由哪块盘执行」是 **job 自己的属性**（2026-09-25，本节头的 plan）：发布时定死、
# 此后不随课程 mode 漂移。为什么必须落成字段而不是每次现算：mode 是易变的（hub 内存表、
# 控制台可热切），用它当判据 ⇒ 切一次模式，历史 job 的归属就跳一次（事故现场：两小时前
# 缺 bun 被拒的那个 `kind=run` job 在切成在线后被 tailscale 盘领走）。
#: 合法 kind 全集（`validate_manifest` 与 `KIND_ROLES` 共用一份；穷举由用例钉住）。
MANIFEST_KINDS: tuple[str, ...] = ("ppo", "bc", "iter", "run", "script")
#: kind → 归属角色（**唯一**映射）：`run`（整段自主）= 离线盘的活；其余（逐轮/整轮/BC/
#: 一次性脚本）都是在线盘的活。加新 kind 必须同时给出角色，否则 `test_role_routing` 当场红。
KIND_ROLES: dict[str, str] = {
    "run": ROLE_OFFLINE,
    "iter": ROLE_ONLINE,
    "ppo": ROLE_ONLINE,
    "bc": ROLE_ONLINE,
    "script": ROLE_ONLINE,
}
#: BC 作业的 kind（★M5/Q5，2026-10-08）——需求 7 点名的那一种活。
KIND_BC = "bc"
#: 一次性脚本 job（2026-12-07，plan/temp-training-jobs.plan.md §3.1）：`nn-training/**/*.py`
#: + argv 上云跑一次，回传 exit_code / 日志尾 / 小产物；无 reward/γ/λ/init_weights 语义。
KIND_SCRIPT = "script"
#: **双角色 kind 集**（★M5/Q5）：这些 kind 的作业两种 worker 都能领——豁免的只是**角色闸**
#: （`store_leases.role_blocked` 的 ①）；「领取后独占 / 不长备份副本」也挂在它上面。
#: `KIND_ROLES` **不动**：它仍是「这个 kind 的默认归属」，双角色是叠加在归属之上的豁免
#: （bc 缺省归在线盘，但自主盘也能领——需求 7）。script（2026-12-07）同样双角色：
#: 一次性探针该在哪台有空就在哪台跑。
#:
#: ⚠ 这个集合**不管活性**。曾经 `script` 只靠「也在 BOTH_ROLE_KINDS 里」就继承了 BC 的
#: 进度活性判据（900s 窗，唯一刷新源 `POST /jobs/{id}/epoch`），而一次性脚本全程不发 epoch
#: ⇒ 超过 15 分钟的临时 job 被判孤儿、回池、被第二台节点重领重跑（2026-12-07 评审 P0）。
#: 「角色豁免」与「进度判活」是两件事，判据源就得分两个集合。
BOTH_ROLE_KINDS: frozenset[str] = frozenset({KIND_BC, KIND_SCRIPT})
#: **进度锚定活性**的 kind 集：这些 kind 没有心跳线程，租约活性只认
#: `POST /jobs/{id}/epoch` 的进度锚（`store_leases._lease_state` 的 BC 分支），独占窗 =
#: `BC_PROGRESS_STALE_SEC`。课程级独占锁（`_bc_lock_write`）与 drain 判据同源。
#:
#: script **不在**这里：它有自己的执行器（`remote/script_job.py`）按 `BEAT_SEC` 打心跳，
#: 活性回到通用的 `CLAIM_TTL_SEC` + 心跳那一档。
PROGRESS_LIVENESS_KINDS: frozenset[str] = frozenset({KIND_BC})


def role_of(manifest: Mapping[str, object]) -> str:
    """job 归属角色：`manifest.role` 优先；缺失/非法 ⇒ 按 `kind` 兜底。

    **不拒单**：旧 job（发布早于本字段）不能因为缺字段变孤儿（它们的 kind 就已经说明了
    归属）；未知 kind 也回落 online（`validate_manifest` 已在入口挡掉未知 kind）。
    """
    raw = str(manifest.get(ROLE_FIELD) or "").strip().lower()
    if raw in ROLES:
        return raw
    return KIND_ROLES.get(str(manifest.get("kind") or "ppo"), ROLE_ONLINE)


# ------------------------------------------------------------------ M3: kind=iter
# plan/remote-wire-remediation.plan.md §5.2：新 job kind =「一整轮」——节点自己跑
# rollout（bun 调 exporter 产 shard）→ 接着跑既有 PPO 链路 → 只回传权重/report。
# 与 BC 同一条 kind 通道（照 MANIFEST_BC_* 的先例），mode 红线互斥。
#: kind=iter 追加必填：TS 运行时 zip 的 sha256 + rollout 规格。
MANIFEST_ITER_EXTRA: tuple[str, ...] = ("ts_code_sha256", "rollout")
# ------------------------------------------------------------------ TS 导出器路径
# `tools/sim/*.ts` 的真实文件名 —— 这是 **TS↔Python 的产物契约**，故与 wire 协议同住一层：
# 长驻池按**同质入口**建（`worker/serve_pool.py`）、本机停等 cmd 由此拼（`biz/cmd.py`）、
# 云机找 TS 根时按它探路（`remote/run_loop.py`）—— 各处抄一份字面量就等着谁先漂。
#: 逐局 rollout 导出器（kind=iter / kind=run）。
ROLLOUT_SCRIPT = "tools/sim/export-rl-rollout.ts"
#: 离线评估导出器（云机评估；`biz/eval_local.py` 建 cmd 时也用它）。
EVAL_SCRIPT = "tools/sim/export-eval-game.ts"
#: goal / intent 两个半 MDP 导出器（本机 `biz/cmd.py` 按模式选它们；节点侧 argv 白名单
#: 放行 intent——2026-11-28 P′-4a 的远端 PPO 支持 intent；goal 仍不放行）。
GOAL_SCRIPT = "tools/sim/export-goal-rollout.ts"
INTENT_SCRIPT = "tools/sim/export-intent-rollout.ts"
#: P′-4c（2026-12-01）：option-low 的 per-tick 24 联合动作导出器（远端 PPO 已接线）。
OPTION_LOW_SCRIPT = "tools/sim/export-option-low-rollout.ts"
#: BC 单局教师导出器（God-AI 一局 → BCV2 容器；2026-12-08 进同质池）。
BC_SCRIPT = "tools/sim/export-godai-bc.ts"
#: G3 配对门单行导出器（同 (stage, seed) 两臂 → gate_row.json；2026-12-08 进同质池）。
OPTION_LOW_GATE_SCRIPT = "tools/sim/export-option-low-gate.ts"

#: 长驻池的**同质入口**（2026-09-28）：一个 worker 按每行首个 **mode token** 分派到任一导出器。
#:
#: 为什么（用户点名，`docs/nn/runtime-opt.md` §27.10/§28）：原先池按导出器分「腿」——worker 的入口在
#: 起进程时就烧死（`bun <exporter>.ts --serve`），于是「用哪个导出器」成了池的**形状**，进而长出
#: 「预热得猜腿 / 换腿要退役空闲 worker / 混模式的轮拿不到池」这一整类问题。而这些导出器都是
#: `runServe(main)` 的**无状态外壳**（每局新建 World），分家是历史包袱 ⇒ 把「选哪个导出器」从
#: **起进程时的 argv** 挪到 **每行的 token**。
SERVE_ANY_SCRIPT = "tools/sim/serve-any.ts"

#: 导出器 → mode token —— `tools/agent/persist-pool.ts::PERSIST_MODE_BY_ENTRY` 的 Python 镜像。
#: 值域必须与 `tools/sim/serve-any.ts::SERVE_MODES` 的键集逐字相同（那是**协议面**：改一侧=
#: 改另一侧）；TS 侧有对拍用例（`tests/serve-any.test.ts`），Python 侧由
#: `tests/worker/test_remote_serve_pool.py` 钉住本表被真的送进了 worker 的 stdin。
SERVE_MODE_BY_SCRIPT: Mapping[str, str] = {
    ROLLOUT_SCRIPT: "rollout",
    EVAL_SCRIPT: "eval",
    GOAL_SCRIPT: "goal",
    INTENT_SCRIPT: "intent",
    OPTION_LOW_SCRIPT: "option-low",
    BC_SCRIPT: "bc",
    OPTION_LOW_GATE_SCRIPT: "eval-gate",
}


def serve_mode_for(argv0: str) -> str | None:
    """这一局的 argv[0] 该送哪个 mode token；`None` = 这个脚本不进池（未知/不支持的导出器）。

    按**规范化路径**比（正/反斜杠、前导 `./`、绝对路径都认）——与 `serve_pool` 原来的 `owns()`
    同一套容错，只是判据从「是不是本池那个脚本」换成「是不是池认识的导出器」。
    """
    key = str(argv0).replace("\\", "/").lstrip("./")
    mode = SERVE_MODE_BY_SCRIPT.get(key)
    if mode is not None:
        return mode
    base = key.rsplit("/", 1)[-1]
    for script, token in SERVE_MODE_BY_SCRIPT.items():
        if script.rsplit("/", 1)[-1] == base:
            return token
    return None

#: TS 源码 zip 里允许出现的 exporter（argv[0] 白名单）。**只**放行 rollout 采集器：
#: argv 来自 hub（可信方），但白名单让「协议字段被误当命令执行」不可能发生。
#: intent 采集器自 2026-11-28（P′-4a）起放行：远端训练核已能消费 intent 步 shard；
#: 它仍不在 `serve_pool.SERVE_CAPABLE_SCRIPTS` 里（per-game spawn，不进长驻池）。
ROLLOUT_SCRIPTS: tuple[str, ...] = (ROLLOUT_SCRIPT, INTENT_SCRIPT, OPTION_LOW_SCRIPT)
#: rollout 规格里 argv 内嵌路径的允许前缀（job 目录内的相对路径，防越界）。
#: 端口无关：worker 一律以 job 目录为 cwd 执行 argv。
ITER_OUT_REL = "w"
#: 上云 rollout 写进 shard manifest 的 `node` 标签（hub 侧 argv 里的字面量）。
#: 与本地 `local` 区分（可溯源），同时是 §5.5① 逐位对拍的基准——验收时本地也用
#: 同一 argv（同标签）重跑，逐字节比对才成立。
ITER_NODE_LABEL = "node"

# ------------------------------------------------------------------ 半离线: kind="run"
# 「云端整段自主」job：hub 只在交接时给一次（课程 + 初始权重 + 代码 + **计划**），
# 节点从此不依赖 hub —— 自己按计划把剩余轮次跑完（rollout + PPO 全在节点），逐轮
# 把权重/指标写进本地产物目录（Kaggle /kaggle/working、Colab Drive），可打包下载、
# 可跨会话续跑。
#
# 与 kind=iter 的关系（**不是 fork，是延长**）：本 job 自己的那一轮（`it`）与 kind=iter
# **逐字段同构**（`rollout` + `ts_code_sha256` 必填、data_fp = 该轮声明集），节点走的
# 也是同一条执行链；区别只在尾巴——跑完本轮到 `plan.json` 继续把后续轮次自己跑完。
# 于是「离线轮」与「hub 监管轮」的行/产物/校验口径完全一致。
#: 计划文件名（payload 内，与 init_weights.json 同层；sha 进 manifest 而**不是**全文——
#: argv 模板 + 逐轮对集可达百 KB 量级，不该让 hub 每轮轮询都解析一遍）。
PLAN_NAME = "plan.json"
PLAN_PROTO = 1
#: kind=run 追加必填：kind=iter 的两项 + 计划的 sha256。
MANIFEST_RUN_EXTRA: tuple[str, ...] = (*MANIFEST_ITER_EXTRA, "plan_sha256")
#: 半离线轮写进 shard manifest 的 `node` 标签（与 `node`/`local` 区分：可溯源到
#: 「这一批局是云端自主段跑的」）。
RUN_NODE_LABEL = "run"
#: **课程无限**（`iters <= 0`）时一个离线段的**缺省段长**。
#: ⚠ **它不是上界，也不是任何闸**（2026-11-22 用户口径：「一切以课程定义为准，程序里不要
#: 设置任何上界」）。历史：本常量原名 `RUN_MAX_ITERS_HARD_CAP = 500`，同时扮演「拒导闸」/
#: 「段长钳制」/「静态预判线」三个角色，结果是 g9-def（课程 `iters=1000`、已跑 497 ⇒ 剩
#: 503 轮）在控制台被**当场拒导**，只能去改课程文件迁就程序里的一个数字——本末倒置。
#: 现行口径：
#:   * **有限课程**（`iters > 0`）⇒ 终点**恒等于课程 `iters`**，程序不再钳、不再拒；
#:   * **无限课程**（`iters <= 0`）⇒ 课程没给终点，段长由 `--run-max-iters` 指定，缺省就是
#:     这个值（它只是「给一个没有长度的东西一个长度」，不是限制别人）；
#:   * `--run-max-iters` 只会把段**缩短**，永远不会让任何东西被拒。
#: 与 `dashboard/src/server/bundles/export.ts` 的静态预判不再有同名常量（那条预判只保留
#: 「缺起点权重」与「无剩余轮次」两条，见 `exportGuardReason`）。
RUN_SEGMENT_DEFAULT_ITERS = 500

# ------------------------------------------------------------------ 校验模型（B5）
#
# 为什么是 pydantic（`python.refactor.md` §P0-4 / §7.1）：manifest 来自网络、必须校验、
# 要报**字段级**错误。手写 `isinstance` 链能校验，但错误信息靠拼字符串、类型不进 mypy 视野；
# 模型让「哪个字段、期望什么」由**一份声明**回答。
#
# 三个刻意的口径（都是为了**不改变今天收/拒的集合**）：
#   * `extra="allow"`：未知字段**保留**（proto=1 的「未知字段忽略」，而 `normalize_manifest`
#     历来返回原字典的浅拷贝 —— 丢掉未知键会让 payload 与账本静默少字段）；
#   * **严格标量**：`bool` 不是 `int` 的替身（`True` 混进配额会静默变成 1）、`"5"` 也不是
#     （手写检查历来拒字符串数字）；`int` 仍是 `float` 的合法替身（`gamma=1` 合法），
#     且**保留原类型**（`1` 不会变成 `1.0` —— manifest 会进 jsonl/账本，序列化文本要逐字稳定）；
#   * 协议红线的错误文案**逐字保留**（`proto=` / `kind=` / `mode='bc'` / `role=` / `缺失必填字段`），
#     它们被用例与现场日志当关键词用。
StrictInt = Annotated[int, Field(strict=True)]
#: `float | int`（不是 float 一把梭）：保留原类型，且 `bool` 与字符串都被拒。
StrictNum = Annotated[float, Field(strict=True)] | Annotated[int, Field(strict=True)]
NonEmptyStr = Annotated[str, Field(min_length=1)]


def required_of(kind: str) -> tuple[str, ...]:
    """kind → 必填字段集（模型与下游共用一份；加 kind 只改 `MANIFEST_*_EXTRA` 常量）。

    `script`（2026-12-07）走**独立契约**（`ScriptManifest`），不套 PPO 的必填集——它的
    「必填」里没有 course/reward/γ/λ/init_weights/data_fp 这些 PPO 语义字段。
    """
    if kind == KIND_SCRIPT:
        return MANIFEST_SCRIPT_REQUIRED
    required = [k for k in MANIFEST_REQUIRED if not (kind == "bc" and k in MANIFEST_BC_EXEMPT)]
    if kind == "bc":
        required += list(MANIFEST_BC_EXTRA)
    if kind == "iter":
        required += list(MANIFEST_ITER_EXTRA)
    if kind == "run":
        required += list(MANIFEST_RUN_EXTRA)
    return tuple(required)


class Manifest(BaseModel):
    """job manifest 的 wire 形状（proto=1）。

    字段分三档：① **必填**（缺则拒，集合由 `required_of(kind)` 算）；② **按 kind 必填** ——
    声明成 `X | None`，缺席由 `_check_declaration` 拦；③ 可选（默认值仍由
    `MANIFEST_OPTIONAL_DEFAULTS` 补，模型不把它们写进字段表，否则 bc 作业会凭空多出
    `reward_formula: null` 这类键）。
    """

    model_config = ConfigDict(extra="allow")

    # ① 必填（`kind=bc` 免除的那几个单独声明在下面，带 `| None`）
    proto: int
    runId: NonEmptyStr  # noqa: N815 —— wire 字段名就是 `runId`（改它会破 wire 兼容）
    job_id: NonEmptyStr
    commit: NonEmptyStr
    code_sha256: NonEmptyStr
    course: NonEmptyStr
    course_fp: NonEmptyStr
    mode: NonEmptyStr
    seed: NonEmptyStr
    init_weights_fp: NonEmptyStr
    data_fp: NonEmptyStr
    payload_sha256: NonEmptyStr

    # ② 按 kind 必填 / 只在存在时校验类型
    kind: str = "ppo"
    it: StrictInt | None = None
    epochs: StrictInt | None = None
    mb: StrictInt | None = None
    metrics_version: StrictInt | None = None
    lr: StrictNum | None = None
    gamma: StrictNum | None = None
    lam: StrictNum | None = None
    reward_formula: object | None = None  # 只查存在，不查类型（与手写检查同口径）
    formula_hash: object | None = None
    arch: str | None = None
    ts_code_sha256: str | None = None
    plan_sha256: str | None = None
    rollout: dict | None = None
    role: str | None = None

    # ③ 可选但**有类型**的（手写检查历来校验它们）
    normalize_ret: Annotated[bool, Field(strict=True)] = False
    kickstart_kl: StrictNum = 0.0
    per_stage_quota: StrictInt = 0

    @model_validator(mode="before")
    @classmethod
    def _check_declaration(cls, data: object) -> object:
        """声明面：kind 合法 + 按 kind 的必填集。必须先于字段校验（否则默认值会掩盖缺席）。"""
        if not isinstance(data, dict):
            raise ProtocolError(f"manifest 必须是对象，收到 {type(data).__name__}")
        kind = str(data.get("kind", "ppo") or "ppo")
        if kind not in MANIFEST_KINDS:
            # 允许列表与 `KIND_ROLES` 同一份（`MANIFEST_KINDS`）——加 kind 而忘了给角色会当场红。
            raise ProtocolError(
                f"kind={kind!r} 未知（只认 {'|'.join(repr(k) for k in MANIFEST_KINDS)}）——拒收"
            )
        missing = [k for k in required_of(kind) if k not in data]
        if missing:
            raise ProtocolError(f"manifest 缺失必填字段: {missing}")
        return {**data, "kind": kind}

    @model_validator(mode="after")
    def _check_red_lines(self) -> Manifest:
        """协议红线：版本 / 区间 / kind↔mode↔arch / role 词域 / rollout 规格。"""
        if self.proto != PROTO:
            raise ProtocolError(f"proto={self.proto!r} != {PROTO}（协议版本不匹配）")
        for k in ("gamma", "lam", "lr"):
            v = getattr(self, k)
            if v is not None and float(v) <= 0:
                raise ProtocolError(f"{k} 必须 > 0，收到 {v!r}")
        if float(self.kickstart_kl) < 0:
            raise ProtocolError("kickstart_kl 必须 >= 0")
        if self.per_stage_quota < 0:
            raise ProtocolError(f"per_stage_quota 必须是非负整数，收到 {self.per_stage_quota!r}")
        # kind 红线（plan/bc-cloud-integration.plan.md §1）：ppo 仅 per-tick（v1 原红线），
        # bc 仅 mode="bc"——两种任务类型在 mode 通道上互斥，杜绝串型。
        if self.kind == "bc":
            if self.mode != "bc":
                raise ProtocolError(f"kind=bc 要求 mode='bc'，收到 {self.mode!r}（拒收）")
            if self.arch not in ("bc", "student"):
                raise ProtocolError(
                    f"bc manifest arch 必须是 'bc'|'student'，收到 {self.arch!r}"
                )
        elif self.mode not in ("per-tick", "intent", "option-low"):
            # M3 mode 互斥红线：iter/ppo/run 只承载 per-tick / intent / option-low rollout
            #（goal 导出器的 rollout 语义未在远端训练核里实现）。
            raise ProtocolError(
                f"mode={self.mode!r} 不支持远程（远端训练核只有 per-tick / intent / option-low）"
            )
        if self.kind == "iter":
            # rollout 规格逐字段校验并归一化（argv 白名单 / 相对路径 / 重复局）
            self.rollout = validate_rollout_spec(cast(dict, self.rollout))
        # 归属字段（2026-09-25）：**可选**（旧 job 没有它 ⇒ `role_of` 按 kind 兜底），
        # 但一旦存在就必须合法——一个拼错的 role 静默变成 online 正是那种「看不见」的失败。
        if self.role not in (None, "") and str(self.role) not in ROLES:
            raise ProtocolError(f"{ROLE_FIELD}={self.role!r} 未知（只认 {list(ROLES)}）——拒收")
        return self


def _validation_text(e: ValidationError) -> str:
    """pydantic 的类型错误 → 带**字段定位**的一行（`manifest 校验失败：it: …`）。"""
    parts = []
    for err in e.errors():
        loc = ".".join(str(p) for p in err["loc"]) or "<根>"
        parts.append(f"{loc}: {err['msg']}")
    return "manifest 校验失败：" + "；".join(parts)


def normalize_manifest(m: dict) -> dict:
    """校验 + 归一化 job manifest（proto=1：缺失必填 fail fast，未知字段保留）。

    现在是 `Manifest.model_validate` 的**薄包装**（B5，2026-11-18）：模型拥有字段级校验与
    全部协议红线，这里只做两件模型不该管的事 —— ① 把 pydantic 的类型错误翻成
    `ProtocolError`（带字段级定位）；② 按 `MANIFEST_OPTIONAL_DEFAULTS` 补默认值、保留原字典
    里的未知字段（`dict(m)` 就是今天的返回形状；改 `model_dump()` 会让未知键与「缺席 vs null」
    的区分静默变样）。校验失败抛 `ProtocolError`，错误信息指明缺失/非法字段。

    kind=script（2026-12-07）在**进入 PPO 模型之前**早退到 `normalize_script_manifest`：
    PPO 的必填档与红线（mode↔kind、γ/λ/lr…）对一次性脚本没有语义，套上去只会拒收合法活。
    """
    if isinstance(m, Mapping) and str(m.get("kind") or "") == KIND_SCRIPT:
        return normalize_script_manifest(dict(m))
    try:
        model = Manifest.model_validate(m)
    except ValidationError as e:
        raise ProtocolError(_validation_text(e)) from None
    out = dict(m)
    for k, v in MANIFEST_OPTIONAL_DEFAULTS.items():
        out.setdefault(k, v)
    if model.kind == "iter":
        out["rollout"] = model.rollout  # 归一化后的规格（argv[0] 归位、默认值补齐）
    # P3：装载器只认两档；拼错的值不能静默退化成 eager（那是「manifest 说 lazy，
    # 日志一切正常只是没生效」的错账）。
    if out.get("ppo_loader") not in ("eager", "lazy"):
        raise ProtocolError(
            f"ppo_loader={out.get('ppo_loader')!r} 未知（只认 'eager' | 'lazy'）——拒收"
        )
    return out


# ------------------------------------------------------------------ data_fp


#: data_fp 条目 = (shard 目录名, wver, stage, seed)。
DataFpEntries = Sequence[tuple[str, str, int, int]]


def data_fp_entries(entries: DataFpEntries) -> str:
    """data_fp 的核心：对**声明**的 shard 条目集做 sha256（排序后逐字段拼接）。

    单独抽出来是为了 M3：上云 rollout 的 shard 由节点现产，hub 侧没有目录可读，
    只能对「声明集」（argv 里逐局的 stage/seed + 约定的 wver）算期望值。节点跑完后
    对**实产**目录调 `data_fp()`（同一函数、同一拼接顺序）再比对——两侧算法同源，
    所以「相等」严格等价于「实产集 == 声明集」，任一侧漏局/多局都会露出来。
    """
    ents = sorted(entries, key=lambda e: e[0])
    h = hashlib.sha256()
    for name, wver, stage, seed in ents:
        h.update(name.encode("utf-8"))
        h.update(wver.encode("utf-8"))
        h.update(str(stage).encode("utf-8"))
        h.update(str(seed).encode("utf-8"))
    return h.hexdigest()


def d14_corpus_match(job_course_fp: str, job_corpus_fp: str, shard_manifest: dict) -> bool:
    """D14 装载校验的比对规则（DECISIONS §2026-09-13-level-extraction · 全文 → docs/nn/training-stack.md §25）。

    双侧都有 corpus_fp（语料身份 = env+reward 解析值语义哈希）⇒ 比 corpus_fp——
    预算/路径/注释类课程 mid-run 编辑只动 course_fp（文件血缘），不得触发拒收。
    任一侧缺 corpus_fp（legacy shard / 旧 job）⇒ 回退文件血缘 course_fp 逐字比对。

    ★ 为什么它住 protocol 而不是 worker：这条规则有**两个**执行端——云 worker 装载时
    逐 shard 判（拒收），hub 打包时也逐 shard 判（`hub_client.iter_shard_dirs` 只挑
    匹配的进 payload）。两份实现漂开就是一个死循环：发布端放进一个异血缘 shard、云端
    整份 job 拒收、训练轮等一个永不回传的结果（2026-09-20 事故：c6-chip it16 的 payload
    里混进了 21 个旧血缘 shard，云 worker 报 `D14 course_fp 不匹配` 整份退回）。
    同一函数 = 同一判据，打包集恒等于云端会接受的集合。
    """
    s_corpus = str(shard_manifest.get("corpus_fp", "") or "")
    if job_corpus_fp and s_corpus:
        return job_corpus_fp == s_corpus
    return str(shard_manifest.get("course_fp", "")) == job_course_fp


def shard_lineage_ok(
    shard_dir: str | Path, course_fp: str, corpus_fp: str, log=lambda msg: None
) -> bool:
    """shard 的 manifest 是否与本次 job 同血缘（读不到 = 不收，宁可少一份也不整份被云拒）。"""
    d = Path(shard_dir)
    try:
        mm = json.loads((d / "manifest.json").read_text(encoding="utf-8"))
    except (OSError, ValueError) as e:
        log(f"[publish] D14: 剔除 {d.name}（shard manifest 不可读: {e}）")
        return False
    if d14_corpus_match(course_fp, corpus_fp, mm):
        return True
    log(
        f"[publish] D14: 剔除 {d.name}（shard 血缘 "
        f"{str(mm.get('course_fp'))[:12]}…/{str(mm.get('corpus_fp') or '-')[:12]}… != "
        f"job {course_fp[:12]}…/{corpus_fp[:12] or '-'}…）"
    )
    return False


def shard_corpus_skipped(shard_dir: str | Path) -> bool:
    """ratio 未选中的 shard 只有 manifest（`corpus_skipped=true`）——不得进 payload。"""
    try:
        mm = json.loads((Path(shard_dir) / "manifest.json").read_text(encoding="utf-8"))
    except (OSError, ValueError):
        return False
    return mm.get("corpus_skipped") is True


def data_fp(shard_dirs: Sequence[str | Path], *, mem: Mapping[str, dict] | None = None) -> str:
    """D1 data_fp：sha256(按字典序排列的 shard 相对路径 + 各 manifest {wver,stage,seed})。

    shard_dirs：本轮应训 shard 目录（绝对/相对路径均可，按 basename 字典序排序——
    排序以 shard 目录名（rl_s{stage}_seed{seed}）为键，与打包/装载口径一致）。
    任一侧重算必须得到同一值（hub 打包时写入、验收时本地重算比对——防 ABA，D12）。

    `mem`（零落盘，2026-10-28）：`name → manifest`。dispatch 腿回传的 shard 从来不在盘上，
    占位路径的 `.name` 就是键——命中 `mem` 直接取元数据，不去读一个不存在的
    `manifest.json`（否则每轮发布都抛 `ProtocolError`）。缺省 `None` = 逐字节旧行为。
    """
    entries: list[tuple[str, str, int, int]] = []
    for d in shard_dirs:
        p = Path(d)
        mm = (mem or {}).get(p.name)
        if mm is None:
            mp = p / "manifest.json"
            try:
                with open(mp, encoding="utf-8") as f:
                    mm = json.load(f)
            except (OSError, ValueError) as e:
                raise ProtocolError(f"data_fp: 读 {mp} 失败: {e}") from e
        entries.append(
            (
                p.name,  # rl_s{stage}_seed{seed}
                str(mm.get("wver", "")),
                int(mm.get("stage", -1)),
                int(mm.get("seed", -1)),
            )
        )
    return data_fp_entries(entries)


# ------------------------------------------------------------------ M3 rollout 规格
#
# 为什么 argv 是规格的 SSOT（而不是 stages/seeds/difficulty 一堆字段）：
# hub 侧本来就有 `biz/cmd.build_rollout_cmd` 拼装本机 rollout 命令（三导出器 + 课程
# 覆盖 + D14 血缘，单源）。上云时**用同一个函数**、只把路径换成 job 目录内的相对
# 路径，再把它交给节点执行 ⇒ 「节点跑的采集」与「本机跑的采集」逐字节同命令，
# 逐位对拍（计划 §5.5①）是构造性质而不是靠人去对对参数。新增一个字段就等于在
# 协议里复制一份 cmd.py 的知识，迟早漂。

#: argv 里必须携带的相对路径 flag（job 目录为 cwd）。
_ITER_PATH_FLAGS: tuple[str, ...] = ("--out", "--weights")
#: rollout 规格默认值（缺省即旧行为，additive）。
ROLLOUT_SPEC_DEFAULTS: dict[str, object] = {
    "wver": "",
    # 缺席 = 1（历史默认，逐字节兼容）；**显式 0 = 节点自定**（2026-10-09，
    # plan/course-workers-removal：并发是机器侧属性，节点按 `cpu_worker_slots()` 定）。
    "workers": 1,
    # 0 = plan 没给 ⇒ **节点兜底硬顶**（`iter_rollout.DEFAULT_GAME_TIMEOUT_SEC`）。
    # 2026-09-22 改口径：旧注释写的是「0 = 不设单局超时（本机历史行为）」，也就是一个卡住的
    # bun 子进程可以永远等下去——it34 实测 rollout 中途停了 651s（10 局卡死、日志只有计数）。
    # 本机 rollout 不受影响（它不看这个字段），云端必须有个上限。
    "game_timeout_sec": 0.0,
    "bun": "bun",  # 节点侧 bun 可执行名（PATH 查找）；空 = 用节点默认
}


def shard_name(stage: int, seed: int) -> str:
    """shard 目录名（与 `export-rl-rollout.ts` 的 `rl_s${si}_seed${seed}` 同源）。"""
    return f"rl_s{stage}_seed{seed}"


def parse_shard_name(name: str) -> tuple[int, int] | None:
    """`rl_s{stage}_seed{seed}` -> (stage, seed)；不匹配返回 None（不抛）。"""
    m = re.fullmatch(r"rl_s(\d+)_seed(\d+)", str(name or ""))
    if m is None:
        return None
    return int(m.group(1)), int(m.group(2))


#: Windows 盘符前缀（`C:` / `c:`）——绝对值与 drive-relative 都算，跨平台一律拒。
_WIN_DRIVE_RE = re.compile(r"^[A-Za-z]:")


def _iter_flag_value(argv: list[str], flag: str) -> int:
    """取 argv 里 `flag` 的单个整数值；缺失/重复/非整数一律 ProtocolError。

    重复出列（`--stages 0 --stages 1`）也是个坑：导出器只会吃到一个，声明集却可能
    按另一个算——声明集必须就是**实际会执行**的那一组，所以重复直接拒收。
    """
    vals = [argv[i + 1] for i, a in enumerate(argv) if a == flag]
    if len(vals) != 1:
        raise ProtocolError(f"rollout.argv 的 {flag} 必须恰好出现 1 次，实得 {len(vals)} 次")
    try:
        return int(vals[0])
    except (TypeError, ValueError):
        raise ProtocolError(f"rollout.argv 的 {flag} 必须是单个整数，收到 {vals[0]!r}") from None


def _iter_rel_path(value: object, flag: str) -> str:
    """校验 argv 里的路径参数是 job 目录内的相对路径（拒绝对路径 / `..` / 空）。

    跨平台（2026-09-17 修）：`os.path.isabs` / `Path.is_absolute` 只看**当前内核**的
    规则——Linux 上 `C:/weights.json` 两者都判 False，于是 Windows 盘符路径能静默过门，
    到节点上却变成宿主盘上的文件（或直接跑挂）。节点的 cwd 契约不随着 hub 的内核变，
    所以盘符（含 drive-relative `c:x`）与 UNC 在任何平台都在这里拒收。
    """
    s = str(value or "")
    if not s:
        raise ProtocolError(f"rollout.argv 的 {flag} 不能为空")
    if (
        os.path.isabs(s)
        or Path(s).is_absolute()
        or s.startswith(("~", r"\\"))  # ~ 家目录 / UNC（`\\\\host\\share`）
        or _WIN_DRIVE_RE.match(s)  # `C:/x` / `C:\\x` / `C:x`（drive-relative）
    ):
        raise ProtocolError(
            f"rollout.argv 的 {flag}={s!r} 必须是相对路径（节点以 job 目录为 cwd）"
        )
    parts = Path(s).parts
    if ".." in parts:
        raise ProtocolError(f"rollout.argv 的 {flag}={s!r} 不得包含 ..（越界）")
    return s


def validate_rollout_spec(spec: object) -> dict:
    """校验 + 归一化 manifest 的 `rollout` 子字典（kind=iter）。失败抛 ProtocolError。

    归一化后 shape：
      {argv: [[str, ...], ...], wver: str, workers: int, game_timeout_sec: float, bun: str}
    argv 每项 = 一局的完整命令，**不含** bun 路径（worker 用自己的 bun；argv[0] 是
    exporter 脚本，受 `ROLLOUT_SCRIPTS` 白名单约束）。
    """
    if not isinstance(spec, dict):
        raise ProtocolError(f"manifest.rollout 必须是对象，收到 {type(spec).__name__}")
    # `volume`（2026-10-07，plan/rollout-stage-balance §4.5）：动态采集的**运行时块**，
    # 只由**节点自己**（`plan.iter_spec` 从计划块合成）填——`kind=run` 自产自销，因此不在
    # wire 兼容面上。这里只要求「是对象」：完整形状 + 同源校验在
    # `worker.volume_alloc.validate_runtime_volume`（节点在用它之前跑，失败即响亮报错），
    # 免得在本层抄第三份字段表。
    # `greedy_quota` / `greedy_round_target`（2026-11-11，plan/greedy-offline-autonomous）：
    # 自主云机轮内的 greedy 采集预算。**只在课程声明了 `greedy_quota` 时出现**——
    # 缺席的旧包输出逐字节不变（两个键都不在默认表里）。
    allowed = set(ROLLOUT_SPEC_DEFAULTS) | {
        "argv",
        "volume",
        "greedy_quota",
        "greedy_round_target",
    }
    out = dict(ROLLOUT_SPEC_DEFAULTS)
    for k, v in spec.items():
        if k not in allowed:
            raise ProtocolError(
                f"manifest.rollout 未知字段 {k!r}（允许：{sorted(allowed)}——拒绝，非忽略）"
            )
        out[k] = v
    if "volume" in out and not isinstance(out["volume"], dict):
        raise ProtocolError(
            f"manifest.rollout.volume 必须是对象，收到 {type(out['volume']).__name__}"
        )
    if "greedy_quota" in out and out["greedy_quota"] is not None:
        if not isinstance(out["greedy_quota"], dict):
            raise ProtocolError(
                f"manifest.rollout.greedy_quota 必须是对象，收到 {type(out['greedy_quota']).__name__}"
            )
        raw_target = out.get("greedy_round_target")
        if isinstance(raw_target, bool) or not isinstance(raw_target, int) or raw_target <= 0:
            raise ProtocolError(
                "manifest.rollout.greedy_quota 需要同批的 greedy_round_target（本轮**放大后**的"
                f"总 target，正整数），实得 {raw_target!r}——分母缺失就无从算 12%"
            )
    elif "greedy_round_target" in out:
        raise ProtocolError(
            "manifest.rollout.greedy_round_target 只与 greedy_quota 一起出现（孤键 = 半份契约，拒收）"
        )
    raw_argv = spec.get("argv")
    if not isinstance(raw_argv, list) or not raw_argv:
        raise ProtocolError("manifest.rollout.argv 必须是非空数组（每局一项）")
    argv_out: list[list[str]] = []
    seen: set[tuple[int, int]] = set()
    for i, item in enumerate(raw_argv):
        if not isinstance(item, list) or len(item) < 2:
            raise ProtocolError(f"manifest.rollout.argv[{i}] 必须是长度 >=2 的字符串数组")
        argv = [str(x) for x in item]
        if not all(isinstance(x, str) for x in item):
            raise ProtocolError(f"manifest.rollout.argv[{i}] 含非字符串元素（拒收）")
        script = argv[0].replace("\\", "/").lstrip("./")
        if script not in ROLLOUT_SCRIPTS:
            raise ProtocolError(
                f"manifest.rollout.argv[{i}][0]={argv[0]!r} 不在白名单 {list(ROLLOUT_SCRIPTS)}（拒收）"
            )
        argv[0] = script
        st = _iter_flag_value(argv, "--stages")
        sd = _iter_flag_value(argv, "--seeds")
        for flag in _ITER_PATH_FLAGS:
            if flag not in argv:
                raise ProtocolError(f"manifest.rollout.argv[{i}] 缺 {flag}（节点无法定位产物）")
            j = argv.index(flag)
            if j + 1 >= len(argv):
                raise ProtocolError(f"manifest.rollout.argv[{i}] 的 {flag} 没有取值")
            argv[j + 1] = _iter_rel_path(argv[j + 1], flag)
        if (st, sd) in seen:
            raise ProtocolError(f"manifest.rollout.argv 重复声明同一局 (stage={st}, seed={sd})")
        seen.add((st, sd))
        argv_out.append(argv)
    out["argv"] = argv_out
    out["wver"] = str(out["wver"] or "")
    # workers：**缺席 = 1**（历史默认，逐字节兼容：树内两个生产者——`worker.iter_job.build_iter_spec`
    # 与 `worker.plan.iter_spec`——总是显式写这个键，缺席只对手写/在飞的老 spec 有意义）；
    # **显式 0 = 节点自定（auto）**（2026-10-09，plan/course-workers-removal §3-S2-1）：
    # 节点按本机核数（`cpu_worker_slots()`）定并发——这是 kind=iter 唯一能表达「并发由跑 rollout
    # 的那台机器决定」的 wire 形状。负值/非整数仍拒收：0 现在有**定义**（机器自定），
    # 「配错」与「没配」不再可混——旧口径「显式 0 拒收」按新语义换靶，不是放宽纪律。
    _w: object = 1 if out["workers"] is None else out["workers"]
    if isinstance(_w, bool):
        raise ProtocolError(f"manifest.rollout.workers 必须是整数，收到 {_w!r}")
    if isinstance(_w, int):
        _wn = _w
    elif isinstance(_w, str) and _w.isdigit():
        _wn = int(_w)
    else:
        raise ProtocolError(f"manifest.rollout.workers 必须是整数，收到 {_w!r}")
    if _wn < 0:
        raise ProtocolError("manifest.rollout.workers 必须 >= 0（0 = 节点自定；负值拒收）")
    out["workers"] = _wn
    _t: object = 0.0 if out["game_timeout_sec"] is None else out["game_timeout_sec"]
    if isinstance(_t, bool) or not isinstance(_t, (int, float)):
        raise ProtocolError(f"manifest.rollout.game_timeout_sec 必须是数字，收到 {_t!r}")
    if float(_t) < 0:
        raise ProtocolError(
            "manifest.rollout.game_timeout_sec 必须 >= 0（0 = 节点兜底硬顶，不是不限）"
        )
    out["game_timeout_sec"] = float(_t)
    out["bun"] = str(out["bun"] or "bun")
    return out


def iter_declared_entries(spec: dict) -> list[tuple[str, str, int, int]]:
    """rollout 规格 → 声明的 data_fp 条目集（与 argv 一一对应，不可能漂）。"""
    wver = str(spec.get("wver") or "")
    ents: list[tuple[str, str, int, int]] = []
    for argv in spec["argv"]:
        st = _iter_flag_value(list(argv), "--stages")
        sd = _iter_flag_value(list(argv), "--seeds")
        ents.append((shard_name(st, sd), wver, st, sd))
    return ents


def iter_expected_data_fp(spec: dict) -> str:
    """kind=iter 的 manifest.data_fp = 对**声明集**的 data_fp（hub 算、节点复算比对）。"""
    return data_fp_entries(iter_declared_entries(spec))


# ------------------------------------------------------------------ 一次性脚本: kind="script"
# plan/temp-training-jobs.plan.md §3.1（2026-12-07）：`nn-training/**/*.py` + argv 上云跑一次，
# 回传 exit_code / 日志尾 / 小产物。**独立契约**——不复用 PPO `Manifest` 的无条件必填档与
# mode/γ/λ 红线（那些对本 kind 没有语义），也不进 `_stage_keys` 的 PPO 分支。
#：本 kind 的必填字段（`required_of("script")` 返回它）。
MANIFEST_SCRIPT_REQUIRED: tuple[str, ...] = (
    "proto",
    "kind",
    "job_id",
    "runId",
    "it",
    "commit",
    "code_sha256",
    "payload_sha256",  # payload.zip（manifest.json + inputs.tar.gz）的 sha；下载层无条件读它
    "seed",
    "script",
    "argv",
    "timeout_sec",
)
#: v1 支持的执行引擎（只有节点 venv）。
SCRIPT_PYTHON_ENGINES: tuple[str, ...] = ("venv",)
#: 双生脚本的运行时键（2026-12-07）：同一个 job 可带 torch / paddle 两份实现，
#: 节点按自己解析出的 backend 选一份执行（`remote/script_job.py`）。
SCRIPT_RUNTIMES: tuple[str, ...] = ("torch", "paddle")
#: 执行超时缺省 / 硬上限（秒）。
SCRIPT_TIMEOUT_DEFAULT = 1800
SCRIPT_TIMEOUT_MAX = 3600


class ScriptInput(BaseModel):
    """一个输入目录（语料/数据/权重…）：本机相对仓库根打包上传，节点解到 `<run_root>/<mount>`。"""

    model_config = ConfigDict(extra="allow")

    #: 本机路径（相对**仓库根**，路径守卫见 `_script_rel_path`）。
    src: NonEmptyStr
    #: `inputs.tar.gz`（压缩包）的 sha256——节点按它缓存，命中不重解。
    sha256: NonEmptyStr
    #: 压缩包字节数（发布端自检；节点只做日志）。
    bytes: StrictInt
    #: 节点上的解压点（相对 run_root）；缺省 = `src`。
    mount: str | None = None


class ScriptManifest(BaseModel):
    """kind=script 的 wire 形状（独立于 PPO `Manifest`）。

    字段分档：① 必填（`MANIFEST_SCRIPT_REQUIRED`）；② 可选带默认（inputs/artifacts/
    python/timeout_sec/role）。`extra="allow"`：未知字段保留（与其它 kind 同口径）。
    """

    model_config = ConfigDict(extra="allow")

    proto: int
    kind: str = KIND_SCRIPT
    job_id: NonEmptyStr
    runId: NonEmptyStr  # noqa: N815 —— wire 字段名就是 `runId`（与其它 kind 同形）
    it: StrictInt
    commit: NonEmptyStr
    code_sha256: NonEmptyStr
    payload_sha256: NonEmptyStr
    seed: NonEmptyStr
    script: NonEmptyStr
    argv: list[str]
    inputs: list[ScriptInput] = Field(default_factory=list)
    artifacts: list[str] = Field(default_factory=list)
    timeout_sec: StrictInt = SCRIPT_TIMEOUT_DEFAULT
    python: str = "venv"
    #: 双生脚本（2026-12-07）：`{"torch": "probes/x.py", "paddle": "probes/x_paddle.py"}`。
    #: **可选**：旧 manifest 没有这个键 ⇒ 节点按 `script` 单版本执行（向后兼容）。
    #: 发布端（`publish_script_job`）强制两份齐全；消费端只校验形状。
    scripts: dict[str, str] = Field(default_factory=dict)
    #: 运行时能力需求（2026-12-07）：`["torch"]` / `["paddle"]`；hub 派发时按 worker
    #: 自报能力过滤（缺省空 = 兼容旧 job，谁都能领）。
    requires: list[str] = Field(default_factory=list)
    role: str | None = None

    @model_validator(mode="before")
    @classmethod
    def _check_kind(cls, data: object) -> object:
        if not isinstance(data, dict):
            raise ProtocolError(f"script manifest 必须是对象，收到 {type(data).__name__}")
        kind = str(data.get("kind") or KIND_SCRIPT)
        if kind != KIND_SCRIPT:
            raise ProtocolError(
                f"ScriptManifest 只收 kind='script'，收到 {kind!r}——走 normalize_manifest 的 PPO 分支"
            )
        return {**data, "kind": KIND_SCRIPT}

    @model_validator(mode="after")
    def _check_red_lines(self) -> ScriptManifest:
        if self.proto != PROTO:
            raise ProtocolError(f"proto={self.proto!r} != {PROTO}（协议版本不匹配）")
        self.script = _script_rel_path(self.script, "script")
        for i, a in enumerate(self.argv):
            if "\x00" in a:
                raise ProtocolError(f"argv[{i}] 含 NUL 字节——拒收")
        if not 1 <= self.timeout_sec <= SCRIPT_TIMEOUT_MAX:
            raise ProtocolError(
                f"timeout_sec={self.timeout_sec!r} 越界（合法 1..{SCRIPT_TIMEOUT_MAX}）"
            )
        if self.python not in SCRIPT_PYTHON_ENGINES:
            raise ProtocolError(
                f"python={self.python!r} 不支持（v1 只认 {list(SCRIPT_PYTHON_ENGINES)}）"
            )
        for rt, rel in self.scripts.items():
            if rt not in SCRIPT_RUNTIMES:
                raise ProtocolError(
                    f"scripts 键 {rt!r} 未知（只认 {list(SCRIPT_RUNTIMES)}）——拒收"
                )
            self.scripts[rt] = _script_rel_path(rel, f"scripts[{rt}]")
        for i, req in enumerate(self.requires):
            if req not in SCRIPT_RUNTIMES:
                raise ProtocolError(
                    f"requires[{i}]={req!r} 未知（只认 {list(SCRIPT_RUNTIMES)}）——拒收"
                )
        for i, inp in enumerate(self.inputs):
            inp.src = _script_rel_path(inp.src, f"inputs[{i}].src")
            if inp.mount is None:
                inp.mount = inp.src
            else:
                inp.mount = _script_rel_path(inp.mount, f"inputs[{i}].mount")
            if len(inp.sha256) != 64 or any(c not in "0123456789abcdef" for c in inp.sha256):
                raise ProtocolError(
                    f"inputs[{i}].sha256={inp.sha256[:16]!r}… 不是 64 位小写 hex（压缩包 sha）"
                )
            if inp.bytes < 0:
                raise ProtocolError(f"inputs[{i}].bytes={inp.bytes!r} 必须 >= 0")
        for i, pat in enumerate(self.artifacts):
            _script_rel_path(pat, f"artifacts[{i}]")
        if self.role not in (None, "") and str(self.role) not in ROLES:
            raise ProtocolError(f"{ROLE_FIELD}={self.role!r} 未知（只认 {list(ROLES)}）——拒收")
        return self


def _script_rel_path(value: object, field: str) -> str:
    """script/inputs/artifacts 的相对路径守卫：拒绝绝对路径、盘符、反斜杠、`..`、空。

    与 `_iter_rel_path` 的区别是**刻意**的：后者面向 rollout argv（认 UNC/`~` 但只逐段查
    `..`），本函数面向「从本机打包 / 往节点解压」的路径，更严——任意反斜杠都拒（跨平台
    打包的 arcname 一律正斜杠），盘符与绝对路径一律拒。
    """
    s = str(value or "")
    if not s:
        raise ProtocolError(f"{field} 不能为空")
    if "\\" in s:
        raise ProtocolError(f"{field}={s!r} 含反斜杠——打包/解压路径一律用正斜杠")
    if (
        os.path.isabs(s)
        or Path(s).is_absolute()
        or s.startswith("~")
        or _WIN_DRIVE_RE.match(s)
    ):
        raise ProtocolError(f"{field}={s!r} 必须是相对路径（相对仓库根）")
    if ".." in Path(s).parts:
        raise ProtocolError(f"{field}={s!r} 不得包含 ..（越界）")
    return s


def normalize_script_manifest(m: dict) -> dict:
    """校验 + 归一化 kind=script 的 manifest（`ScriptManifest` 的薄包装）。

    与 `normalize_manifest` 同口径：pydantic 类型错误翻成带字段定位的 `ProtocolError`；
    返回原字典浅拷贝 + 缺省键补齐（inputs/artifacts/python/timeout_sec），未知字段保留。
    """
    try:
        model = ScriptManifest.model_validate(m)
    except ValidationError as e:
        raise ProtocolError(_validation_text(e)) from None
    out = dict(m)
    out.setdefault("inputs", [])
    out.setdefault("artifacts", [])
    out.setdefault("python", "venv")
    out.setdefault("timeout_sec", SCRIPT_TIMEOUT_DEFAULT)
    out["kind"] = KIND_SCRIPT
    if model.inputs:
        out["inputs"] = [
            {
                "src": i.src,
                "sha256": i.sha256,
                "bytes": i.bytes,
                "mount": i.mount if i.mount is not None else i.src,
            }
            for i in model.inputs
        ]
    return out
