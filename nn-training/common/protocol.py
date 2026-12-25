"""common/protocol.py — remote PPO job protocol (pure, torch-free, stdlib-only).

Single source of truth for the wire contract between the hub (TrainingLoop remote
branch + hub-server) and the cloud worker (`python -m remote_worker`). Design doc:
`plan/remote-ppo-architecture.md` §6 (D1/D5/D6/D9/D12), manifest fields §13 附录 A.

Contents (all pure functions / constants — no torch, no ppo import):
  * manifest validation (required-field fail fast, unknown fields ignored)
  * `data_fp` — sha256 over sorted shard relative paths + each manifest's
    {wver, stage, seed} (D1; local recompute == manifest value on both sides)
  * payload zip pack/unpack (shard dirs + manifest.json), with `payload_sha256`
  * idempotency key = (runId, course_fp, it, init_weights_fp, data_fp) (D1 +
    2026-09-24 job 身份事故：**课程身份必须进键**，否则单进程多课程下两门课共享一个
    job_id ⇒ hub 的首匹配路由让两个 trainer 读到同一份结果）
  * per-job deterministic numpy seed = hash(runId, it, init_weights_fp) (D5)
  * result envelope validation (weights_json + opt_tar + agg + commit_echo)
  * auth: bearer token header name (D9)

Rationale for torch-free: the hub (TrainingLoop remote branch + hub-server) must
never import torch (D2) — this module is imported by both hub-side and worker-side
code, so it must be importable with zero torch/numpy cost (numpy is acceptable;
test_no_torch_on_import guards the `import trainer.run_rl` chain).
"""

from __future__ import annotations

import base64
import binascii
import hashlib
import re
import zipfile
from collections.abc import Sequence
from pathlib import Path
from typing import Annotated

# 2026-11-18（B5）：`common/` 的第三方例外**只有 pydantic**（理由与总闸见 `common/__init__`
# 层契约①）：result 信封来自网络，字段级校验 + 类型进 mypy 视野。
from pydantic import BaseModel, ConfigDict, Field, ValidationError, model_validator

# ------------------------------------------------------------------ 下沉（S5 第六刀，2026-09-27）
# 「失败类型族」→ `common/errors.py`；「传输编码 / v1+v2 线格式」→ `common/wire_codec.py`。
# 实现搬家、名字留门面 ⇒ 全仓 `from common.protocol import …` 一行不改。
# ⚠ `errors` 是**叶子**（stdlib only）——`wire_codec` 与 `protocol` 都向下依赖它，勿把边反过来。
from common.errors import (
    NET_ERRORS as NET_ERRORS,
)
from common.errors import (
    CodeChangedError as CodeChangedError,
)
from common.errors import (
    JobCancelledError as JobCancelledError,
)
from common.errors import (
    JobFailedError as JobFailedError,
)
from common.errors import (
    ProtocolError as ProtocolError,
)
from common.errors import (
    RetryableError as RetryableError,
)
from common.errors import (
    UnreapableChildError as UnreapableChildError,
)
from common.manifest import (
    _ITER_PATH_FLAGS as _ITER_PATH_FLAGS,
)
from common.manifest import (
    _WIN_DRIVE_RE as _WIN_DRIVE_RE,
)
from common.manifest import (
    BOTH_ROLE_KINDS as BOTH_ROLE_KINDS,
)
from common.manifest import (
    EVAL_SCRIPT as EVAL_SCRIPT,
)
from common.manifest import (
    ITER_NODE_LABEL as ITER_NODE_LABEL,
)
from common.manifest import (
    ITER_OUT_REL as ITER_OUT_REL,
)
from common.manifest import (
    KIND_BC as KIND_BC,
)
from common.manifest import (
    KIND_ROLES as KIND_ROLES,
)
from common.manifest import (
    KIND_SCRIPT as KIND_SCRIPT,
)
from common.manifest import (
    MANIFEST_BC_EXEMPT as MANIFEST_BC_EXEMPT,
)
from common.manifest import (
    MANIFEST_BC_EXTRA as MANIFEST_BC_EXTRA,
)
from common.manifest import (
    MANIFEST_ITER_EXTRA as MANIFEST_ITER_EXTRA,
)
from common.manifest import (
    MANIFEST_KINDS as MANIFEST_KINDS,
)
from common.manifest import (
    MANIFEST_OPTIONAL_DEFAULTS as MANIFEST_OPTIONAL_DEFAULTS,
)
from common.manifest import (
    MANIFEST_REQUIRED as MANIFEST_REQUIRED,
)
from common.manifest import (
    MANIFEST_RUN_EXTRA as MANIFEST_RUN_EXTRA,
)
from common.manifest import (
    PLAN_NAME as PLAN_NAME,
)
from common.manifest import (
    PLAN_PROTO as PLAN_PROTO,
)
from common.manifest import (
    PROGRESS_LIVENESS_KINDS as PROGRESS_LIVENESS_KINDS,
)
from common.manifest import (
    PROTO as PROTO,
)
from common.manifest import (
    ROLE_FIELD as ROLE_FIELD,
)
from common.manifest import (
    ROLE_OFFLINE as ROLE_OFFLINE,
)
from common.manifest import (
    ROLE_ONLINE as ROLE_ONLINE,
)
from common.manifest import (
    ROLES as ROLES,
)
from common.manifest import (
    ROLLOUT_SCRIPT as ROLLOUT_SCRIPT,
)
from common.manifest import (
    ROLLOUT_SCRIPTS as ROLLOUT_SCRIPTS,
)
from common.manifest import (
    ROLLOUT_SPEC_DEFAULTS as ROLLOUT_SPEC_DEFAULTS,
)
from common.manifest import (
    RUN_NODE_LABEL as RUN_NODE_LABEL,
)
from common.manifest import (
    RUN_SEGMENT_DEFAULT_ITERS as RUN_SEGMENT_DEFAULT_ITERS,
)
from common.manifest import (
    SERVE_ANY_SCRIPT as SERVE_ANY_SCRIPT,
)
from common.manifest import (
    SERVE_MODE_BY_SCRIPT as SERVE_MODE_BY_SCRIPT,
)

# ------------------------------------------------------------------ 下沉（S5 第九刀，2026-09-27）
# 「job manifest 契约」→ `common/manifest.py`（proto/role 词汇 · `MANIFEST_*` schema ·
# kind→role · TS/plan 产物契约 · rollout 规格校验 · shard 命名与 `data_fp`）。
# 实现搬家、名字留门面 ⇒ 全仓 `from common.protocol import …` 一行不改。
# ⚠ `ROLE_HEADER` 与 `role_from_header` 仍住本模块（**请求头**面，不是 manifest）。
from common.manifest import (
    DataFpEntries as DataFpEntries,
)
from common.manifest import (
    _iter_flag_value as _iter_flag_value,
)
from common.manifest import (
    _iter_rel_path as _iter_rel_path,
)
from common.manifest import (
    d14_corpus_match as d14_corpus_match,
)
from common.manifest import (
    data_fp as data_fp,
)
from common.manifest import (
    data_fp_entries as data_fp_entries,
)
from common.manifest import (
    iter_declared_entries as iter_declared_entries,
)
from common.manifest import (
    iter_expected_data_fp as iter_expected_data_fp,
)
from common.manifest import (
    normalize_manifest as normalize_manifest,
)
from common.manifest import (
    parse_shard_name as parse_shard_name,
)
from common.manifest import (
    role_of as role_of,
)
from common.manifest import (
    serve_mode_for as serve_mode_for,
)
from common.manifest import (
    shard_corpus_skipped as shard_corpus_skipped,
)
from common.manifest import (
    shard_lineage_ok as shard_lineage_ok,
)
from common.manifest import (
    shard_name as shard_name,
)
from common.manifest import (
    validate_rollout_spec as validate_rollout_spec,
)
from common.payload import (
    INIT_WEIGHTS_NAME as INIT_WEIGHTS_NAME,
)
from common.payload import (
    PAYLOAD_LEGACY_NAMES as PAYLOAD_LEGACY_NAMES,
)
from common.payload import (
    PAYLOAD_NAME as PAYLOAD_NAME,
)
from common.payload import (
    PAYLOAD_PERTURB_NAME as PAYLOAD_PERTURB_NAME,
)
from common.payload import (
    PAYLOAD_XZ_PRESET as PAYLOAD_XZ_PRESET,
)
from common.payload import (
    _add_bytes as _add_bytes,
)
from common.payload import (
    _extract_archive as _extract_archive,
)
from common.payload import (
    find_payload as find_payload,
)
from common.payload import (
    pack_payload as pack_payload,
)
from common.payload import (
    unpack_payload as unpack_payload,
)
from common.wire_codec import (
    _GZIP_MAGIC as _GZIP_MAGIC,
)
from common.wire_codec import (
    _HDR_LEN_BYTES as _HDR_LEN_BYTES,
)
from common.wire_codec import (
    _WIRE_GZIP_LEVEL as _WIRE_GZIP_LEVEL,
)
from common.wire_codec import (
    BLOB_FIELDS as BLOB_FIELDS,
)
from common.wire_codec import (
    WIRE_JOB_CONTENT_TYPE as WIRE_JOB_CONTENT_TYPE,
)
from common.wire_codec import (
    WIRE_JOB_MAGIC as WIRE_JOB_MAGIC,
)
from common.wire_codec import (
    WIRE_V2_CONTENT_TYPE as WIRE_V2_CONTENT_TYPE,
)
from common.wire_codec import (
    WIRE_V2_MAGIC as WIRE_V2_MAGIC,
)
from common.wire_codec import (
    _pack_wire as _pack_wire,
)
from common.wire_codec import (
    _unpack_wire as _unpack_wire,
)
from common.wire_codec import (
    decode_opt_tar as decode_opt_tar,
)
from common.wire_codec import (
    decode_weights_json as decode_weights_json,
)
from common.wire_codec import (
    encode_opt_tar as encode_opt_tar,
)
from common.wire_codec import (
    encode_weights_json as encode_weights_json,
)
from common.wire_codec import (
    pack_job_v2 as pack_job_v2,
)
from common.wire_codec import (
    pack_result_v2 as pack_result_v2,
)
from common.wire_codec import (
    unpack_job_v2 as unpack_job_v2,
)
from common.wire_codec import (
    unpack_result_v2 as unpack_result_v2,
)

# ------------------------------------------------------------------ constants

# §343（2026-09-06）竞速广播 → P3b（2026-09-12，DECISIONS supersede §343）改回
# 独占加超时：领取即设租约（CLAIM_TTL_SEC），心跳续租，过期回池。LEASE_SEC 只留
# 旧租约兼容读；HEARTBEAT_SEC 仍是 worker 心跳周期。hub 重启即丢租约（首写锁定兜底）、
# D8 账本重建语义不变。
LEASE_SEC = 30 * 60  # （兼容）旧租约时长；现行调度只认 CLAIM_TTL_SEC
#: 独占租约 TTL（plan multi-course-parallel-training P3b §3.9：supersede §343——
#: 多 worker 时竞速广播改独占加超时）。领取即设租约（owner + expiry 同时置），
#: 心跳 60s 续租，TTL 内无心跳 → 回池。LEASE_SEC 只留旧租约兼容读。
CLAIM_TTL_SEC = 300
HEARTBEAT_SEC = 60  # （兼容）旧心跳周期；仅旧租约模式 hub 的 worker 心跳线程使用
AUTH_HEADER = "Authorization"  # Bearer <token>（D9；token 永不落盘/落日志）

#: worker → hub：worker 身份（`<env>-<link>`，如 `kaggle-t`；本机 = `local`）——hub 靠它数
#: 「有几个**不同**的 worker」（隧道回源把全流量归成 127.0.0.1，源 IP 在此不可用）。
#: 名字由 `common/env_probe.py` 的判据在 worker 侧算一次并显式下传（plan/worker-name-readable）；
#: 旧 worker 仍报 `hostname:pid`，照旧入账（历史 id 不映射，用户裁决 ②）。
WORKER_ID_HEADER = "X-Worker-Id"
#: 「还在轮询」的判定窗口（秒）：超过它没再出现过就当该 worker 已离场，不参与判定。
#: （2026-09-22 P3 竞速退役：本窗口现在**只**服务 `active_worker_count()` 的避让链。）
WORKER_SEEN_WINDOW_SEC = 180.0

# ---- 归属角色（role）：本会话属于哪块盘（2026-09-25，语义从「能力」升级）----
# 原来是「能力声明」（`--offline` = 我能自主跑完整段），现在是**归属声明**。
# 为什么必须换（2026-09-25 云机接错盘的事故，plan/online-offline-role-routing.plan.md §1）：
# `kind=run`（整段）**确实**由 tailscale 盘跑得动——它有能力；事故正是「有能力的盘接了不
# 属于它的整段 job」。能力闸拦不住接错盘 ⇒ 判据必须是**角色**（该由哪块盘执行）。
# 头名与取值**保持逐字节不变**（`X-Battle-Offline: 1`）：混合部署里旧 hub/旧 worker 用同一
# 份字面量，改名只会让带标 worker 在旧 hub 上静默掉线，而“归属判断是否正确”与名字无关。
#: 角色头（peek / claim / 轮询面通用）：带它 = 本会话属于**离线盘**；缺席 = 在线盘。
ROLE_HEADER = "X-Battle-Offline"
#: 头的规范值（历史值 `1`；解析同时接受角色字面量 `offline`）。
ROLE_HEADER_VALUE = "1"


def sampler_auth_key(node: dict) -> str:
    """采样节点鉴权键的唯一口径：兼容归一化配置 `key` 与 `rl-config.json` 原始 `authKey`。

    原先 `remote/dev_code.py::_node_auth` 与 `worker/option_low_gate.py::_auth_key`
    逐字节重复；放在 L0 协议层让两条腿共用一份，避免一边改了兼容规则另一边静默 401。
    """
    return str(node.get("key") if node.get("key") is not None else node.get("authKey", ""))


def role_from_header(raw: object) -> str:
    """角色头 → 角色（缺头 / 空 / `0` / `false` 一律 = **online**）。

    只认白名单真值（不做「非空即有」这类宽松推断）：判错的方向是明确的——低估只是少一个
    能领离线活的人（看得见：队列不降），高估会让在线盘的 worker 领走离线盘的活（看不见）。
    旧 worker 从不带这条头 ⇒ 它们一律按 online 处理（行为与今天一致）。
    """
    val = str(raw or "").strip().lower()
    if val == ROLE_OFFLINE or val in ("1", "true", "yes", "on"):
        return ROLE_OFFLINE
    return ROLE_ONLINE


def rotation_order(order: Sequence[str], start: str | None) -> list[str]:
    """跨课程轮转顺序：从 `start`（上次派发过的课程）的**下一门**开始绕一圈。

    为什么需要它：每课程一条 FIFO，若每次都从 order[0] 开始扫，第一门课的积压会把
    其它课程饿死（20 轮 backlog 的课能把 5 课程机群变成单课程机群）。`start` 不在表里
    （课程被摘除/首次派发）⇒ 原序。纯函数，可单测。
    """
    o = [c for c in order]
    if start is None or start not in o:
        return o
    i = (o.index(start) + 1) % len(o)
    return o[i:] + o[:i]


def may_avoid_stale_holder(requester: str, active_workers: int) -> bool:
    """**是否允许**把「上一份死租约」从它的前持有人手里推开（避让的闸，纯函数）。

    用户口径（2026-09-18）：job 超时回落队首后「改为推送其它 worker」。两个条件：

      · 请求者**有身份**——身份未知（旧 worker / 手写 curl）时无从避让，保守照派；
      · **还有别的活跃 worker** 可以接手——独苗时恒 False。这条是防停摆的硬条件：
        机群里只剩一个工人时，它自己超时过的 job 若也避让，就谁都领不到了（那台
        worker 永远空转，而唯一能干活的就是它）。

    注意分工：**身份是否真是前持有人由 `JobStore.claim` 判断**（只有它知道租约回收
    后的 stale 记录），本函数只管「允不允许避让」。这么拆是因为在队列层先读 stale 记录
    再判身份会踩时序：那一刻过期租约还没被回收，stale 记录还是空的 ⇒ 避让永远不生效
    （2026-09-18 实测：写本函数的第一版就是这个顺序，回归测试当场抓出来）。
    """
    return bool(requester) and int(active_workers) >= 2


# ---- 调度策略已搬到 `common/scheduling.py`（2026-11-18，B8 第二刀）------------------
# 为什么不留在本模块（`python.refactor.md` §5.1）：这里是**线协议**，协议恒定、策略会变。
# 改一个掉队阈值或 push 选人闸，评审不该被迫读一遍线格式。实现逐字节搬走，这里只留门面
# （`X as X`）⇒ 历史 `from common.protocol import …` 一行都不用改。
from common.scheduling import (
    CAP_GPU_PUSH as CAP_GPU_PUSH,
)
from common.scheduling import (
    CAP_OFFLINE_PUSH as CAP_OFFLINE_PUSH,
)
from common.scheduling import (
    CAP_PADDLE as CAP_PADDLE,
)
from common.scheduling import (
    CAP_REPLAY_CORPUS as CAP_REPLAY_CORPUS,
)
from common.scheduling import (
    CAP_TORCH as CAP_TORCH,
)
from common.scheduling import (
    CLAIM_MODE_BACKUP as CLAIM_MODE_BACKUP,
)
from common.scheduling import (
    CLAIM_MODE_EXCLUSIVE as CLAIM_MODE_EXCLUSIVE,
)
from common.scheduling import (
    CLAIM_MODES as CLAIM_MODES,
)
from common.scheduling import (
    DISPATCH_HUB_PUSH as DISPATCH_HUB_PUSH,
)
from common.scheduling import (
    JOB_CANCEL_POLL_SEC as JOB_CANCEL_POLL_SEC,
)
from common.scheduling import (
    NODE_CAPABILITIES as NODE_CAPABILITIES,
)
from common.scheduling import (
    NODE_KINDS as NODE_KINDS,
)
from common.scheduling import (
    PRIORITY_HIGH as PRIORITY_HIGH,
)
from common.scheduling import (
    PRIORITY_HIGHEST as PRIORITY_HIGHEST,
)
from common.scheduling import (
    PRIORITY_LOW as PRIORITY_LOW,
)
from common.scheduling import (
    PRIORITY_MEDIUM as PRIORITY_MEDIUM,
)
from common.scheduling import (
    PRIORITY_NONE as PRIORITY_NONE,
)
from common.scheduling import (
    PRIORITY_ORDER as PRIORITY_ORDER,
)
from common.scheduling import (
    PUSH_AHEAD_DEFAULT as PUSH_AHEAD_DEFAULT,
)
from common.scheduling import (
    PUSH_COOLDOWN_SEC as PUSH_COOLDOWN_SEC,
)
from common.scheduling import (
    PUSH_DEAD_MISSES as PUSH_DEAD_MISSES,
)
from common.scheduling import (
    PUSH_PING_SEC as PUSH_PING_SEC,
)
from common.scheduling import (
    PUSH_POLL_SEC as PUSH_POLL_SEC,
)
from common.scheduling import (
    PUSH_SLOW_RESULT_SEC as PUSH_SLOW_RESULT_SEC,
)
from common.scheduling import (
    PUSH_SLOW_UPLOAD_SEC as PUSH_SLOW_UPLOAD_SEC,
)
from common.scheduling import (
    PUSH_TIMEOUT_SEC as PUSH_TIMEOUT_SEC,
)
from common.scheduling import (
    PUSH_WORKER_PREFIX as PUSH_WORKER_PREFIX,
)
from common.scheduling import (
    STRAGGLER_SEC as STRAGGLER_SEC,
)
from common.scheduling import (
    job_priority as job_priority,
)
from common.scheduling import (
    node_capabilities as node_capabilities,
)
from common.scheduling import (
    pick_push_worker as pick_push_worker,
)
from common.scheduling import (
    push_job_wants_hub_push as push_job_wants_hub_push,
)
from common.scheduling import (
    push_worker_from_node as push_worker_from_node,
)
from common.scheduling import (
    push_worker_id_of as push_worker_id_of,
)
from common.scheduling import (
    sampler_nodes as sampler_nodes,
)

#: 课程模式（`COURSE_MODE_ONLINE` / `COURSE_MODE_OFFLINE` / `COURSE_MODES`）已退役
#: （★M4b，plan/worker-type-dispatch-model §1.2-1：课程不再区分在线/离线，接管 hold
#: 才是「谁在跑」的唯一真源）。wire 上也不再有任何 mode 字段。


def parse_course_arg(raw: object) -> tuple[str, str]:
    """解析一个课程规格：`NAME` / `NAME=mode`（mode 段**已退役**，只为 WARN 而返回）。

    空名/含路径分隔符/含空白 → ProtocolError（**响亮拒启**：课程名进的是磁盘路径，
    `../x` 之类必须在这里断掉，不能等落盘才发现写到别处去了）。
    第二项返回值 = 模式段原文（没有就空串）——它不再是任何判据、不校验值域，
    只用来让调用方（`hub/boot.py`）在启动日志里说一句「模式已退役，按无模式处理」
    （P1-3：不 400，别 brick 老启动脚本）。
    """
    s = str(raw or "").strip()
    name, _, mode = s.partition("=")
    name = name.strip()
    if not name:
        raise ProtocolError(f"课程名不能为空（收到 {raw!r}）")
    if any(ch in name for ch in "/\\") or any(ch.isspace() for ch in name) or name in (".", ".."):
        raise ProtocolError(f"课程名非法（不许路径分隔符/空白）: {name!r}")
    return name, (mode.strip() or "")

#: M2 blob 载荷名（pull 端点 `GET /jobs/{id}/blob?name=opt|ref|demo|init`；push body `blobs`）。
BLOB_OPT = "opt"
BLOB_REF = "ref"
BLOB_DEMO = "demo"
#: opt-blob-diet（2026-09-24，plan/opt-blob-diet.plan.md §3.1）：初始权重的内容寻址段。
#: `sha` = `manifest.init_weights_fp`（**复用既有字段，不新增**——它就是 `sha256_file(args.out)`）；
#: `raw` = 该轮 `init_weights.json` 原样字节（= hub `args.out` = 上游 `result.weights_json`
#: 解码后的字节）。产出方 = hub（`publish_job`），消费方 = worker（restore 的模型权重 +
#: kind=iter 的 rollout）。**取代** tar 里那份重复的 `model.pt`。
BLOB_INIT = "init"
BLOB_NAMES: tuple[str, ...] = (BLOB_OPT, BLOB_REF, BLOB_DEMO, BLOB_INIT)


#: M3：TS 运行时 zip 在 job 目录内的文件名（`GET /jobs/{id}/ts_code` 服务它）。
TS_CODE_NAME = "ts_code.zip"
#: 节点确定性失败标记在 job 目录内的文件名（`POST /jobs/{id}/fail` 写、`GET
#: /jobs/{id}/result` 读；存在 = 这个 job 不会有结果，等下去只会等满超时）。
#: 训练侧**重发同一个 job** 时（同幂等键 → 同 job_id）由 `publish_job` 清除。
FAIL_NAME = "fail.json"
#: 失败原因回传体上限（人读的诊断字符串，1 个文本块足够；防大体打爆 hub 磁盘）。
FAIL_BODY_MAX = 64 * 1024

#: `POST /jobs/{id}/result` 的**请求体上限**（2026-10-17，plan/hub-server-memory-slim L2）。
#:
#: 这是全仓唯一一处**无界读**：`_read_raw_body()` 按 `Content-Length` 一读到尾，随后
#: `json.loads` / `unpack_result_v2` 再翻一倍 ⇒ 一个请求就能把 hub 顶到任意水位，而
#: CPython/Windows 堆释放后不归还（hub 连跑 35h 停在 6.2GB 的机制）。
#:
#: 怎么定的 64MB（不是拍脑袋）：result 体 = result.json（权重/opt 以 base64 内嵌，
#: `hub/store_results.py`）的 wire 形式；实测盘上 `tmp/*/remote-jobs/*/result/result.json`
#: 最大 **260KB**（6 份样本）⇒ 64MB ≈ **250× 余量**。
#: ⚠ 复核方法：各课账本里 `record_result_recv` 那批 `job_result_recv` 计量行就是历史分布，
#: 下次调这个值**先从那里量 p99**，别只看盘上还剩下的那几份。
RESULT_BODY_MAX = 64 * 1024 * 1024

#: `POST /jobs/{id}/start|ready|abandon` 与 `/jobs/priority` / `/jobs/{id}/claim` 的请求体上限：
#: 都是小 JSON（job_id / worker_id / held 列表），比 fail 体小得多。有界是硬要求（远端体绝不
#: 信 Content-Length 之外的暗示）。住协议层：hub 的路由组与调度面都要它。
PRIORITY_BODY_MAX = 64 * 1024
#: `GET /jobs/peek?n=K` 一次最多返回的候选数（软持有深度缺省 3 的上界；防一个 worker 把队首
#: 扫空）。两个读者分住 `hub.schedule`（端点）与 `hub_server`（`HubQueue.peek_jobs` 形参默认
#: 值），谁也 import 不了谁 ⇒ 必须住两边都能 import 的协议层。
PEEK_MAX = 16

# ---- 产物补传（「中途能连上 hub 就自动回传」；2026-09-17）----
# 全离线/半离线段把逐轮产物落在**节点本地**（Kaggle working / Colab Drive），产物本身就
# 是交付面；补传是**第二份拷贝**：节点一旦探到 hub 可达，就 best-effort 把已落盘的轮次
# 与段末摘要推上去，让控制面不用等人搬 zip。**训练永不因网络停摆**（连不上 = 静默跳过）。
#: 补传端点（节点 → hub；两条都必须 Bearer 鉴权，与其余端点同一条边界）。
#: 为什么不做无鉴权的 `/health`：探活要回答的是「**我能不能用**这条链」，不只是「对面
#: 活着」——只证可达的探针会让「token 配错」在第一次上传 2MB 体之后才暴露，而且多一个
#: 对公网泄露「hub 在线」的端点。带 token 探 `/ping` 一次同时证两件事。
OFFLINE_ARTIFACT_PATH = "/offline/artifact"

#: **「已开课」标记**文件名（落在课程 traj 目录下：`<traj-root>/<课>/training-enabled.txt`）。
#:
#: 控制台「开课」写它、「停课」删它；训练侧（`trainer/loop_plan.enabled_courses`）与 hub
#: （`_course_dir_live`）的**发现判据**都要求它存在。
#:
#: 为什么需要一个显式标记，而不是「有账本 = 在训」（2026-09-20 用户报障）：共享 trainer 是
#: **发现式**的（扫 `<traj-root>/*/training_log.jsonl`），而 tmp/ 下堆着几十门历史课的账本
#: ⇒ 进程一启动就把**所有历史课**一起拉进训练（实测：起 trainer 后控制台列出 21 门「正在
#: 训练」）。用户口径（原文）：「课程开训需要用户手动开启」⇒ 课程表 = 账本 ∧ **开课标记**。
#: 标记与账本同住课程目录：一个判据、一处位置，且开/停课各自是一次文件操作（不涉及共享
#: JSON 的读-改-写竞态）。
COURSE_ENABLE_MARKER = "training-enabled.txt"
OFFLINE_RESULT_PATH = "/offline/result"
#: 单轮补传体上限（weights ~0.3MB + opt ~1MB，base64 后 ~1.8MB；8MB 已极宽裕）。
OFFLINE_ARTIFACT_BODY_MAX = 8 * 1024 * 1024
#: 段末摘要体上限（人读的状态 + 计数，1 个文本块足够）。
OFFLINE_RESULT_BODY_MAX = 256 * 1024
#: 产物目录里补传记账文件名（= 已投递项；重启续投靠它，不靠内存）。
OFFLINE_DELIVERED_NAME = "delivered.json"
#: ★ 2026-10-23（plan/push-mode-notebooks §6.4a）：push 腿的**本地 outbox** 容量闸。
#: 正常 hub 每 15s 拉一次并 ack ⇒ 稳态只有 1–2 轮；hub 长时间离线时才会涨。
#: WARN = 一行告警（不拦），MAX = worker 服务端**停止接新单**（当前任务照跑；不静默丢轮）。
OFFLINE_PUSH_OUTBOX_WARN_BYTES = 2 * 1024 * 1024 * 1024
OFFLINE_PUSH_OUTBOX_MAX_BYTES = 4 * 1024 * 1024 * 1024

# ---- 离线 push（hub 经隧道来拉，2026-10-23 plan/push-mode-notebooks §6.2）----
#: 版本门（评审 P1-7）：GPU 的 `/ping` 没有 `proto`，`PushWorkers.ping_all` 也只读
#: `busy/queued/done` —— 所以离线 push 的「对面听得懂吗」只能落在 **`/offline/push/state`**
#: 的应答体上：没有 `proto` 或不等于这个值 ⇒ hub **不派发**（日志指路升级）。
OFFLINE_PUSH_PROTO = "offline_push_v1"
#: worker 侧 HTTP 面（全部 Bearer；方向 = hub 作为出站客户端来调）。
#: 端点是**跨端契约**：hub 派发器（W5）与 worker 服务端（W4）各持一半，两边都只能从这里取。
OFFLINE_PUSH_STATE_PATH = "/offline/push/state"
OFFLINE_PUSH_PROGRESS_PATH = "/offline/push/progress"
OFFLINE_PUSH_ROUND_PATH = "/offline/push/round"
#: 逐轮统计体（评审 P1-3）：与 round 分开取，因为 `oversize` 的轮没有权重体、只有它。
OFFLINE_PUSH_METRICS_PATH = "/offline/push/metrics"
OFFLINE_PUSH_RESULT_PATH = "/offline/push/result"
OFFLINE_PUSH_TASK_PATH = "/offline/push/task"
OFFLINE_PUSH_ACK_PATH = "/offline/push/ack"
OFFLINE_PUSH_CANCEL_PATH = "/offline/push/cancel"
#: 任务外层 zip 上限（§6.3）：超限 413 且**不落半截**（流式写到临时文件，收完才改名）。
OFFLINE_PUSH_TASK_BODY_MAX = 2 * 1024 * 1024 * 1024
#: 外层 zip 的三件（`task.json` + 包 + 锚点）；名字是契约，worker/hub 两侧同源。
OFFLINE_PUSH_TASK_NAME = "task.json"
OFFLINE_PUSH_PACK_DIR = "pack"
OFFLINE_PUSH_RESUME_DIR = "resume"
#: 任务包在 worker 侧的进度面文件名（`{seq, at, kind, it, done, total}`）：
#: push 腿没有「节点 → hub」的上行 POST，进度只能落盘等 hub 来读（`/offline/push/progress`）。
OFFLINE_PUSH_PROGRESS_NAME = "progress.json"
#: 任务包端点（hub → 云机）：把本机的整段任务包 `task-<课>.zip` 递出去。
#: 云机 notebook 的第一条路径就是「先连 hub，能通就从 hub 取包」（用户口径 2026-09-19）。
OFFLINE_TASK_PACK_PATH = "/offline/task-pack"
#: 续跑锚点端点（hub → 云机，2026-09-22）：任务包是导出那一刻的快照，而云机的中断/重领
#: 发生在它之后——重领时 hub 手里可能有更新的（自回传的或人工导入的）**同轮齐全**轮次。
#: `GET /offline/resume?course=<课>` 递元信息（it / 指纹 / 来源 / 指标行 + `files` = 实际文件名）；
#: `GET /offline/resume/blob?course=<课>&it=N&name=<件>` 递字节——**只服务当前锚点那一轮**，
#: 且**只发整份**：delta 只活在「回传进程 + hub 落地器」之间（`hub/deltas.py` 受理时就地重建），
#: hub 树里剩下的都是落地后的整份，`resume_anchor` 也只挑整份轮；还是容器的那些轮是「hub 侧
#: 落地失败」的痕迹（`*.delta` 是回溯面）⇒ 既不交回也不派发，端点白名单里**没有** `.delta` 变体。
#: ⚠ 客户端要「换机接续」时是拿 hub 报的 `files` 取件（老 hub 无该键 ⇒ 按两个候选名各试一次，
#: 见 `remote/offline_boot._RESUME_PART_NAMES`），客户端自己**不做**任何重建/凑链。
OFFLINE_RESUME_PATH = "/offline/resume"
OFFLINE_RESUME_BLOB_PATH = "/offline/resume/blob"
#: 锚点「三件」的**整份名**（白名单：拒路径穿越与「借名读别的文件」；`row.json` 只有这一种名字）。
OFFLINE_RESUME_BLOB_NAMES = ("weights.json", "opt.tar", "row.json")

#: 离线**任务清单 + 领取租约**（hub → 云机，2026-09-25，`plan/offline-task-discovery.plan.md`）：
#: 云机不再要在 notebook 里写死课程名——`GET /offline/tasks` 列出可领的离线任务
#: （课程 + 包 + 新鲜度 + 谁在跑），云机 `claim` → 取包 → 跑完 → `release`，跑完一批再问一次。
OFFLINE_TASKS_PATH = "/offline/tasks"
OFFLINE_CLAIM_PATH = "/offline/claim"
OFFLINE_HEARTBEAT_PATH = "/offline/heartbeat"
OFFLINE_RELEASE_PATH = "/offline/release"
#: 接管（hold）**只读面**（★M1b / plan/worker-type-dispatch-model §1.5.2-P0-5①）：
#: `GET /offline/hold?course=<课>` 回答「这门课上现在有没有活着的接管」——trainer 在
#: **每轮边界**问一次（≤3s 超时，失败退 `tmp/loop-control.json` 文件通道），据此决定
#: 「本机这段该不该让给云机」（`held` 语义）。**只读**：不建 hold、不刷活性、零副作用。
OFFLINE_HOLD_PATH = "/offline/hold"
#: **进度打点**（★M1b / §1.1 Q2）：`POST /offline/progress?course=<课>&lease=<token>`。
#: 与 `heartbeat` 的区别是**唯一**一条：心跳刷 TTL 不刷活性，进度两者都刷（`last_progress_at`）。
#: 打点必须落在**轮内完成事件**上（每 N 局完 / 每 M 秒检查点，M ≤ 300s），不许另开线程
#: ——那正是「心跳活、进度死」的教训（§68：心跳不能当活性）。
OFFLINE_PROGRESS_PATH = "/offline/progress"
#: 清单协议版本：云机据此判断能力（老 hub 没有这个端点 ⇒ 404 ⇒ 降级到 `CFG.course`）。
OFFLINE_QUEUE_VERSION = 1

#: **预取状态上报**（worker → hub；plan/dashboard-ppo-live-rows，2026-10-09）：worker 每轮预取
#: 末尾把「软持有里哪些下好了 / 哪些正在下」报一次，供控制台首页回答「下一轮下好了没」。
#:
#: 为什么**不**开在 `/jobs/*` 下：那一族是取活协议（租约、优先级、游标语义都在里面），而这条
#: 上报是**纯观测**——无副作用、失败即丢、绝不参与任何派发判据（塞进去会把 peek 的
#: 「不认领/无副作用/不动游标」契约弄脏，`tests/hub/test_priority_schedule.py` 钉着它）。
ADMIN_WORKER_PREFETCH_PATH = "/admin/worker-prefetch"
#: **单 job 定向作废**（人 → hub；2026-10-11 事故，plan/aborted-course-revival W7）：
#: 毒 job（三重校验必拒收的那类）以前没有任何人工把手——`/admin/unfreeze` 只解冻、
#: `release_hold` 只解接管，而 `cancel_unsettled_jobs` 是全池撤单且无入口。
#: 形如 `/admin/unfreeze`：400 缺参 / 404 未知 job / **409 在飞（不撤）** /
#: 200 + `{"cancelled": true|false, "inflight": bool, "why": …}`（幂等可重放；
#: 判据与全池版同源，见 `hub/store_ledger.cancel_job`）。
ADMIN_CANCEL_JOB_PATH = "/admin/cancel-job"
#: **推腿结果就绪通知**（worker → hub；2026-10-26）：push worker 的 PPO 一出结果就敲一下
#: hub，让派发器的等待线程**立刻**来取（不必等 `PUSH_POLL_SEC = 10s` 的下一拍）。
#:
#: 它是**性能提示，不是协议事实**：丢了 / 被拒不改变任何结果——真相仍以
#: `GET /jobs/{id}/result` 为准，定时轮询继续兜底（本仓对弱链路的既有纪律）。
#: 鉴权用 worker 自己的 push token（`nodes[].authKey`，它本来就有）：这个端点唯一的
#: 能力是「叫醒等待线程」，不该为了省 10s 把 hub 的管理 token 发给云机。
RESULT_READY_PATH = "/jobs/{jid}/result-ready"
#: 上报的存活窗口（秒）：超窗即剔除（worker 死后不留下幽灵「已下载」）。
#: 取值 = 12 × 预取节拍（`remote/job_round.PREFETCH_ROUND_SEC = 5s`）——形状未变时 worker 不发，
#: 窗口必须宽到「一轮空转」不至于把还活着的持有显示成过期。
WORKER_PREFETCH_TTL_SEC = 60.0

#: **云机错误上报**（worker → hub；plan/component-error-registry §4.3-S3b，2026-10-16）。
#: 诊断动机：云机的两类失败**只在云机**——pull 的机器级停滞 / 瞬时失败（`remote/job_round.py`
#: 的三个 except 分支）与离线段的失败（`remote/run_loop.py` 的 `[run] 失败`，段末摘要只报 `state`）。
#: 控制台的错误登记表因此看不到它们（「只有翻日志才知道原因」）。
#:
#: 形状照抄 `ADMIN_WORKER_PREFETCH_PATH`（同上理由）：刻意**不**开在 `/jobs/*` 下——那一族是
#: 取活协议（租约 / 游标 / 首写语义都在里面），而这条是**纯观测**：无副作用、失败即丢、
#: 绝不参与任何派发判据。读面 `GET /admin/errors?since=<游标>`，hub 侧只是 TTL ring
#: （权威账本在控制台，见 plan §4.4）。
ADMIN_WORKER_ERROR_PATH = "/admin/worker-error"
ADMIN_WORKER_ERRORS_PATH = "/admin/errors"
#: 上报的存活窗口（秒）：超窗即剔除。取值 = 12 × 控制台拉取节拍（`ERROR_SCAN_INTERVAL_MS = 10s`）
#: —— 宽到「一次拉取失败」不会丢，窄到 hub 不会长期服务陈旧错误。hub 重启丢 ring 内的
#: 未拉走条目是**显式接受**的代价（plan §7 Rk3：账本是权威，ring 只是中继）。
WORKER_ERROR_TTL_SEC = 120.0
#: **派发协议版本**（★M1b / §1.5.2-P0-4）：`claim` 必须带 `?proto=2`（本轮 hold 语义）。
#: 缺失 ⇒ 409 `{busy:true, error:<全文>, proto_required:2}`——**为什么借用 `busy` 这个键**：
#: 旧云机（`remote/offline_boot.py` 的 409 分流）在 `busy` 分支会把 `error` **原样打进会话日志**
#: 并走 blocker 路径（本拍不跑、不耗 idle 预算），于是「请刷新 notebook」这句话能真正到达现场，
#: 且**绝不静默双跑**。新码据 `proto_required` 判读。
OFFLINE_CLAIM_PROTO_VERSION = 2
#: 离线租约时长（秒）。为什么与逐轮 job 的 `CLAIM_TTL_SEC = 300` 不同档：离线段是**小时级**
#: （取包 + 跑完整段 + 打包交付），300s 只会让心跳压力白增。心跳周期沿用 `HEARTBEAT_SEC = 60`。
#: 租约只管**领取资格**，不参与回传（`/offline/artifact` 一行不改）：回传靠 `(run_id, it)`
#: 首写幂等兜底 ⇒ 租约过期/被接管**不会**让已跑完的产物作废。
OFFLINE_LEASE_TTL_SEC = 900

_RUN_ID_OK = re.compile(r"^[A-Za-z0-9][A-Za-z0-9._-]*$")
#: run_id 长度上限（它同时是 hub 侧目录名，必须短且有界）。
RUN_ID_MAX = 64


def sanitize_run_id(raw: object) -> str:
    """把远端的 `run_id` 变成**可以安全当目录名**的字符串，否则抛 ProtocolError。

    为什么必须做（这是本端点唯一的路径注入面）：hub 侧要把它拼进
    `job_root/offline/<run_id>/` —— 一个 `../../` 就能在 hub 上写任意文件（补传体还是
    远端控制不了的内容）。规则刻意只放行「字母数字开头 + 字母数字/点/下划线/连字符」：
    真实 run_id 是 `x3-rebirth-a2-<ts>-<rand>` 这种形状，用不着更宽的字符集。
    另外**显式拒绝 `..`**（`.`/`-` 本身合法，但 `a..b` 这种串在 Windows 上的解析
    行为不值得赌）与长度上限（目录名要短、要有界）。

    非字符串（None / 数字 / 列表）一律当成非法，**不做 str() 兜底**：这是不可信输入的
    边界，宽容只会把「上游传错了类型」变成一个看似正常的目录名。
    """
    s = raw.strip() if isinstance(raw, str) else ""
    if not s or len(s) > RUN_ID_MAX or not _RUN_ID_OK.match(s) or ".." in s:
        raise ProtocolError(
            f"run_id 非法（只接受 [A-Za-z0-9][A-Za-z0-9._-]* 且 ≤{RUN_ID_MAX} 字符、不含 '..'）: "
            f"{s[:80]!r}"
        )
    return s
def is_content_sha(s: str) -> bool:
    """内容寻址 sha 的形状判据（64 位小写 hex）。

    用途是**把哨兵值挡在 blob 路径之外**：`manifest.init_weights_fp` 在 BC job 与
    「全新 run 的首轮」上是 `"bc"`（`hub_client.publish_job`：`init_weights_path` 为空
    ⇒ `"bc"`）。拿它去查节点缓存 / 发 `GET ?name=init` 必然落空，会被归成「确定性
    缺失」⇒ `ProtocolError` ⇒ 停腿 / 永久 428（plan/opt-blob-diet.plan.md §3.2，评审 F2）。

    单一实现：download（`resolve_init_weights`）、push 腿（`push_client`）、节点服务端
    （`worker_server._submit`）三处共用，避免各写一份形状判据。
    """
    return len(s) == 64 and all(c in "0123456789abcdef" for c in s)


def blob_path(job_dir: str | Path, name: str) -> Path:
    """内容寻址 blob 在 job 目录内的落盘名（M2；hub 写、pull worker 取）。

    `name` ∈ BLOB_NAMES（opt/ref/demo/init）。raw 字节原样存（无 base64），sha 即键。
    """
    if name not in BLOB_NAMES:
        raise ProtocolError(f"未知 blob 名 {name!r}（只接受 {BLOB_NAMES}）")
    return Path(job_dir) / f"blob.{name}"


# ------------------------------------------------------------------ idempotency（S5 第七刀）
# 「job 身份簇」已下沉 `common/job_identity.py`（幂等键 / job_id / 发布端撞名守卫 + 扫描面常量）。
# 实现搬家、名字留门面 ⇒ 全仓 `from common.protocol import …` 一行不改。
from common.job_identity import (
    SIBLING_MANIFEST_GLOB as SIBLING_MANIFEST_GLOB,
)
from common.job_identity import (
    collision_rows as collision_rows,
)
from common.job_identity import (
    idempotency_key as idempotency_key,
)
from common.job_identity import (
    job_id as job_id,
)


def job_seed(run_id: str, it: int, init_weights_fp: str) -> str:
    """D5 per-job 确定性种子 = hash(runId, it, init_weights_fp)（十六进制串）。

    云 worker 以它为 numpy 种子重新播种后再 load/chunk/update——同 job 重发
    chunk 逐字节一致；跨进程（本地 vs 云）chunk 顺序差异为预期内（D7）。
    """
    h = hashlib.sha256()
    h.update(run_id.encode("utf-8"))
    h.update(str(it).encode("utf-8"))
    h.update(init_weights_fp.encode("utf-8"))
    return h.hexdigest()


# ------------------------------------------------------------------ result


#: 云回传结果的必带键（信封面；`CloudResult` 的必填字段与它同源）。
RESULT_REQUIRED: tuple[str, ...] = (
    "job_id",
    "data_fp",
    "init_weights_fp",
    "weights_json",
    "commit_echo",
)


class CloudResult(BaseModel):
    """云回传结果的**信封**（B5，2026-11-18）。

    模型只表达「结果对象长什么样」（五个必带键 + weights_json 的类型事实）；**跨对象对账**
    （与 manifest 的三方指纹、bc/ppo 的指标族、iter/run 的逐轮形状）留在 `validate_result`：
    它们要 manifest、要改调用方的 dict，不属于一个自洽的模型。

    `extra="allow"`：结果面比信封宽得多（agg/metrics/report/iters/smoke…），未知字段一律保留。
    """

    model_config = ConfigDict(extra="allow")

    job_id: str
    data_fp: str
    init_weights_fp: str
    commit_echo: str
    #: base64 文本或原始字节（wire v1 两种都出现过）；`strict` = 不做 str↔bytes 转换。
    weights_json: Annotated[str, Field(strict=True)] | Annotated[bytes, Field(strict=True)]

    @model_validator(mode="before")
    @classmethod
    def _check_envelope(cls, data: object) -> object:
        if not isinstance(data, dict):
            raise ProtocolError(f"result 必须是对象，收到 {type(data).__name__}")
        for k in RESULT_REQUIRED:
            if k not in data:
                raise ProtocolError(f"result 缺失字段 {k}")
        return data

    @model_validator(mode="after")
    def _weights_json_must_be_non_empty(self) -> CloudResult:
        if not self.weights_json:
            raise ProtocolError("result.weights_json 必须非空（base64 或原始字节）")
        return self


def _result_validation_text(e: ValidationError) -> str:
    """pydantic 的类型错误 → 带**字段定位**的一行（`result 校验失败：job_id: …`）。"""
    parts = []
    for err in e.errors():
        loc = ".".join(str(p) for p in err["loc"]) or "<根>"
        parts.append(f"{loc}: {err['msg']}")
    return "result 校验失败：" + "；".join(parts)


#: kind=script 产物包的**真实门**：压缩后 zip 字节上限（plan/temp-training-jobs.plan.md §3.3）。
#: 按 zip 字节判，不按原始文件之和；超限由发布/执行端明确失败并提示缩小 --artifact。
SCRIPT_ARTIFACT_ZIP_MAX = 8 * 1024 * 1024


def _validate_script_result(
    r: dict,
    manifest: dict,
    *,
    commit_echo_must_match: bool = True,
) -> dict:
    """kind=script 的结果校验（独立于 PPO 信封；plan/temp-training-jobs.plan.md §3.3）。

    刻意**不要求** `data_fp` / `init_weights_fp` / `weights_json` / `commit_echo`——这些是
    PPO/BC 的对账键，一次性脚本没有对应语义。校验面：身份一致、exit_code/timeout 自洽、
    artifacts 索引与内联 zip **逐成员对账**（独立重实现，不信自述 sha）。
    """
    del commit_echo_must_match  # script 无此对账键；保留签名与 PPO 分支同形
    if not isinstance(r, dict):
        raise ProtocolError(f"script result 必须是对象，收到 {type(r).__name__}")
    if str(r.get("kind") or "") != KIND_SCRIPT:
        raise ProtocolError(f"script result 缺 kind='{KIND_SCRIPT}'——拒收")
    jid = str(manifest.get("job_id") or "")
    got_jid = str(r.get("job_id") or "")
    if got_jid != jid:
        raise ProtocolError(f"result.job_id={got_jid!r} != manifest.job_id={jid!r}")
    code = r.get("exit_code")
    if isinstance(code, bool) or not isinstance(code, int):
        raise ProtocolError(f"script result.exit_code 必须是整数，收到 {code!r}")
    timeout = r.get("timeout", False)
    if not isinstance(timeout, bool):
        raise ProtocolError(f"script result.timeout 必须是布尔，收到 {timeout!r}")
    if timeout and code == 0:
        raise ProtocolError("script result 自相矛盾：timeout=true 但 exit_code=0")
    dur = r.get("duration_sec")
    if dur is not None and (isinstance(dur, bool) or not isinstance(dur, (int, float)) or float(dur) < 0):
        raise ProtocolError(f"script result.duration_sec 必须是非负数字，收到 {dur!r}")
    log = r.get("log")
    if log is not None:
        if not isinstance(log, dict):
            raise ProtocolError(f"script result.log 必须是对象，收到 {type(log).__name__}")
        tail, lines, truncated = log.get("tail"), log.get("lines"), log.get("truncated")
        if tail is not None and not isinstance(tail, str):
            raise ProtocolError(f"script result.log.tail 必须是字符串，收到 {tail!r}")
        if lines is not None and (isinstance(lines, bool) or not isinstance(lines, int) or lines < 0):
            raise ProtocolError(f"script result.log.lines 必须是非负整数，收到 {lines!r}")
        if truncated is not None and not isinstance(truncated, bool):
            raise ProtocolError(f"script result.log.truncated 必须是布尔，收到 {truncated!r}")
    arts = r.get("artifacts")
    if not isinstance(arts, list):
        raise ProtocolError(f"script result.artifacts 必须是数组，收到 {type(arts).__name__}")
    index: list[tuple[str, str, int]] = []
    for i, a in enumerate(arts):
        if not isinstance(a, dict):
            raise ProtocolError(f"script result.artifacts[{i}] 必须是对象")
        p = str(a.get("path") or "")
        s = str(a.get("sha256") or "")
        b = a.get("bytes")
        if not p:
            raise ProtocolError(f"script result.artifacts[{i}].path 不能为空")
        if len(s) != 64 or any(c not in "0123456789abcdef" for c in s):
            raise ProtocolError(f"script result.artifacts[{i}].sha256 不是 64 位小写 hex：{s[:16]!r}…")
        if isinstance(b, bool) or not isinstance(b, int) or b < 0:
            raise ProtocolError(f"script result.artifacts[{i}].bytes 必须是非负整数，收到 {b!r}")
        index.append((p, s, b))
    zb64 = r.get("artifacts_zip_b64")
    if index:
        if not isinstance(zb64, str) or not zb64:
            raise ProtocolError("script result 有 artifacts 索引但缺 artifacts_zip_b64")
        try:
            raw = base64.b64decode(zb64)
        except (binascii.Error, ValueError) as e:
            raise ProtocolError(f"artifacts_zip_b64 不是合法 base64：{e}") from None
        if len(raw) > SCRIPT_ARTIFACT_ZIP_MAX:
            raise ProtocolError(
                f"产物 zip {len(raw)} 字节 > 上限 {SCRIPT_ARTIFACT_ZIP_MAX}——请缩小 --artifact 范围"
            )
        import io

        try:
            with zipfile.ZipFile(io.BytesIO(raw)) as zf:
                names = set(zf.namelist())
                for p, s, b in index:
                    if p not in names:
                        raise ProtocolError(f"产物 {p!r} 不在 artifacts zip 内——拒收")
                    data = zf.read(p)
                    if len(data) != b or hashlib.sha256(data).hexdigest() != s:
                        raise ProtocolError(
                            f"产物 {p!r} 的 sha/bytes 与 zip 内容不符——拒收（索引不可信）"
                        )
        except zipfile.BadZipFile:
            raise ProtocolError("artifacts_zip_b64 解出来不是合法 zip——拒收") from None
    out = dict(r)
    out.setdefault("timeout", False)
    out.setdefault("duration_sec", 0.0)
    out["artifacts"] = [{"path": p, "sha256": s, "bytes": b} for p, s, b in index]
    return out


def validate_result(
    r: dict,
    manifest: dict,
    *,
    commit_echo_must_match: bool = True,
) -> dict:
    """云回传结果校验（附录 A）：job_id/data_fp/init_weights_fp 与 manifest 对账 +
    weights_json 非空 + agg 关键字段。返回归一化结果。校验失败抛 ProtocolError。

    信封的字段级校验是 `CloudResult.model_validate`（B5，2026-11-18）的活，这里只留对账与
    逐 kind 的形状检查（它们需要 manifest 或会改写 `r` 本身）。

    commit_echo_must_match=False：hub 侧对账时用（hub 不依赖云 echo 决定 commit
    是否一致——manifest.commit 是 hub 自己写的，echo 只是审计）。

    kind=script（2026-12-07）在**信封之前**早退到 `_validate_script_result`：PPO 的五个必带键
    对一次性脚本没有语义（它们要求 weights_json/base64 等），套上去只会拒收合法活。
    """
    if str(manifest.get("kind") or "") == KIND_SCRIPT:
        return _validate_script_result(r, manifest, commit_echo_must_match=commit_echo_must_match)
    try:
        CloudResult.model_validate(r)
    except ValidationError as e:
        raise ProtocolError(_result_validation_text(e)) from None
    if r["job_id"] != manifest["job_id"]:
        raise ProtocolError(
            f"result.job_id={r['job_id']!r} != manifest.job_id={manifest['job_id']!r}——job 混用"
        )
    if r["data_fp"] != manifest["data_fp"]:
        raise ProtocolError("result.data_fp != manifest.data_fp——训练语料漂移（拒收）")
    if r["init_weights_fp"] != manifest["init_weights_fp"]:
        raise ProtocolError("result.init_weights_fp != manifest.init_weights_fp（拒收）")
    if commit_echo_must_match and r["commit_echo"] != manifest["commit"]:
        raise ProtocolError("result.commit_echo != manifest.commit——代码版本不一致（拒收）")
    if str(manifest.get("kind", "ppo") or "ppo") == "bc":
        # BC 结果：无 agg（PPO 训练指标），改查 metrics（train/bc.py 产出的训练汇总）。
        metrics = r.get("metrics")
        if not isinstance(metrics, dict) or not all(
            k in metrics for k in ("epochs", "train_samples", "val_samples", "best_val_loss")
        ):
            raise ProtocolError(f"bc result.metrics 缺关键字段: {metrics!r}")
        return r
    agg = r.get("agg")
    if not isinstance(agg, dict) or not all(
        k in agg for k in ("policy", "value", "entropy", "kl", "mean_ret")
    ):
        raise ProtocolError(f"result.agg 缺关键字段: {agg!r}")
    kind = str(manifest.get("kind", "ppo") or "ppo")
    if kind in ("iter", "run") and not r.get("smoke"):
        # M3：节点自己跑的 rollout，其采集口径必须随结果回来（hub 侧没有本地 shard
        # 可算 winRate/outcomes/samples——不校验就等于信云侧自报，回归时无法归因）。
        # 冒烟回显（smoke=true）豁免：它刻意不跑 rollout，没有报告可带。
        # kind=run（2026-09-17）：hub 侧同样**没有**这些 shard（它们在节点上跑完即
        # 走），口径同规——「本 job 自己那一轮」的报告。
        r["report"] = validate_iter_report(r.get("report"))
    if kind == "run":
        # 半离线段（kind=run）：结果 = **末轮**的形状（weights/opt/agg/report，可直接
        # 走既有落位链）+ 逐轮明细 `iters` + `it_end`。逐条校验明细：hub 拿不到这些
        # 轮的 shard，但它们**会**进账本/控制台（人据此判断这条腿学没学会），所以
        # 形状与单调性必须成立——garbage-in 就会变成一条看起来正常的假学习曲线。
        rows = r.get("iters")
        if not isinstance(rows, list) or not rows:
            raise ProtocolError(f"kind=run 的 result.iters 必须是非空数组，收到 {type(rows).__name__}")
        prev_it = 0
        for row in rows:
            if not isinstance(row, dict):
                raise ProtocolError(f"result.iters 的元素必须是对象，收到 {type(row).__name__}")
            it_row = row.get("it")
            if isinstance(it_row, bool) or not isinstance(it_row, int):
                raise ProtocolError(f"result.iters[].it 必须是整数，收到 {it_row!r}")
            if it_row <= prev_it:
                raise ProtocolError(f"result.iters 的 it 必须严格递增（{prev_it} -> {it_row}）")
            prev_it = it_row
            row_agg = row.get("agg")
            if not isinstance(row_agg, dict) or not all(
                k in row_agg for k in ("policy", "value", "entropy", "kl", "mean_ret")
            ):
                raise ProtocolError(f"result.iters[it={it_row}].agg 缺关键字段: {row_agg!r}")
            if not r.get("smoke"):
                row["report"] = validate_iter_report(row.get("report"))
        if r.get("it_end") != rows[-1]["it"]:
            raise ProtocolError(
                f"result.it_end={r.get('it_end')!r} != 末轮 it={rows[-1]['it']!r}——结果自相矛盾"
            )
    return r


#: kind=iter 结果必须回传的采集报告字段（照 `biz/reports.combine_reports` 的输出名）。
ITER_REPORT_REQUIRED: tuple[str, ...] = (
    "games",
    "winRate",
    "outcomes",
    "totalSamples",
    "totalTicks",
    "elapsedSec",
    "shards",
)


def validate_iter_report(rep: object) -> dict:
    """校验 kind=iter 回传的采集报告（缺字段/类型错 → ProtocolError，fail fast）。"""
    if not isinstance(rep, dict):
        raise ProtocolError(f"kind=iter 的 result.report 必须是对象，收到 {type(rep).__name__}")
    missing = [k for k in ITER_REPORT_REQUIRED if k not in rep]
    if missing:
        raise ProtocolError(f"kind=iter 的 result.report 缺字段: {missing}")
    for k in ("games", "totalSamples", "totalTicks", "shards"):
        v = rep[k]
        if isinstance(v, bool) or not isinstance(v, int) or v < 0:
            raise ProtocolError(f"report.{k} 必须是非负整数，收到 {v!r}")
    if rep["games"] < 1:
        raise ProtocolError("report.games 必须 >= 1（0 局 = 本轮没采集，不算完成）")
    for k in ("winRate", "elapsedSec"):
        v = rep[k]
        if isinstance(v, bool) or not isinstance(v, (int, float)) or float(v) < 0:
            raise ProtocolError(f"report.{k} 必须是非负数字，收到 {v!r}")
    oc = rep["outcomes"]
    if not isinstance(oc, dict) or not oc:
        raise ProtocolError(f"report.outcomes 必须是非空对象，收到 {oc!r}")
    for k, v in oc.items():
        if isinstance(v, bool) or not isinstance(v, int):
            raise ProtocolError(f"report.outcomes[{k!r}] 必须是整数，收到 {v!r}")
    out = dict(rep)
    out["winRate"] = float(rep["winRate"])
    out["elapsedSec"] = float(rep["elapsedSec"])
    out["outcomes"] = {str(k): int(v) for k, v in oc.items()}
    if not isinstance(out.get("perGame", []), list):
        raise ProtocolError("report.perGame 必须是数组（缺省允许）")
    out.setdefault("perGame", [])
    return out


# ---- 会退火到 ~0 的系数：低于此阈值即视为"关" ----
# 依据（2026-09-10 实测）：kickstart / kl 系数按 `kickstart_kl * decay ** N` 几何衰减，
# **永远到不了精确 0** —— 实测课程跑到 kl = 1.4551915228366852e-11（= 2^-36）时，
# 判据 `> 0` 仍放行，于是白付：ref 权重进 payload（~0.36 MB）+ worker 每轮预计算 3 s。
# 而它的数学贡献 1.46e-11 x 0.126 ≈ 1.8e-12，相对 policy≈0.0046 完全可忽略。
# 用户已确认课程不会回抬 kickstart（2026-09-10）。
NEGLIGIBLE_COEF = 1e-9


def coef_active(x: float) -> bool:
    """系数是否值得付它的开销（> NEGLIGIBLE_COEF）。

    用于 kickstart_kl / kl_coef 这类会退火到 ~0 的旋钮；阈值以下一律按"关"处理，
    从而省掉 ref 权重传输、worker 侧 ref 加载与预计算、engine 侧 ref 前向。
    """
    return float(x) > NEGLIGIBLE_COEF


