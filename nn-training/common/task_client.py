"""common/task_client.py — 节点**任务协议**（提交 / 轮询 / 取消 / 结果容器 / 能力握手）。

2026-11-19 从 `common/distribution.py` 整簇搬出（B8 第十一刀）：那一簇是**协议**（agent 的
`/v1/task`、`/v1/result`、`/v1/cancel` 四张契约 + BCV2/v1 容器解码），而 `distribution` 只该
剩**传输核心**（配置 / 错误分类 / 收工断连 / 唯一 HTTP 漏斗 / 探活）。搬家与升级/重启簇同一
判据：消费者全在 L0 之上，且这一簇没有自己的出口。

⚠ **打桩缝**：本模块经 `distribution.distribution.node_request(...)` 发请求（属性查找，不是
`from … import node_request`）——用例打桩 `common.distribution.node_request` 仍能拦住这里的
每一次出站；改名/内联会让那 20+ 条「零 socket」用例变成静默空操作（本仓已踩过两次）。

红线（不变）：远端结果必须先过 `validate_result()` 再落盘；`unpack_container` 只解容器，不做
校验。取任务的 sync/poll 取舍与 DIST_TASK_ASYNC 语义见 `docs/nn/engineering.md` §220。
"""

from __future__ import annotations

import gzip
import hashlib
import json
import os
import struct
import threading
import time
import urllib.error
import urllib.parse
from collections.abc import Callable
from dataclasses import dataclass

from common import distribution
from common.distribution import (
    NET_ERRORS,
    TRANSIENT_HTTP_STATUS,
    DistError,
    course_name_of,
    request_tag,
    set_request_tag,
)
from common.task_key import TaskKeySpec, task_key

#: 「取包丢失」标记：节点重启 / 权重切换清场后结果缓存为空，轮询 /v1/result 答 404。
#: **单一来源**——本常量在此定义，_poll_result 用它拼消息、is_task_lost_error 用它判据，
#: A/C 层不得各写一份字面量。
TASK_LOST_MARKER = "task lost on node"


def is_task_lost_error(e: BaseException) -> bool:
    """取包丢失（节点重启 / 清场后节点侧结果缓存为空）——**既非背压、也非节点故障**。

    节点没坏，只是它**进程内**那份结果没了（`resultCache` / `failedTasks` / `inflight`
    都是节点内存态，agent 一重启即空）⇒ 正确处置 = 立刻回队重跑（局是 (权重,关卡,种子)
    的纯函数 ⇒ 字节一致）+ 清该节点 reuse 账本（重启同时也意味着它的权重桶可能空了）。

    为什么不并入 is_transient_error：处置与措辞都不同（瞬断=背压退避重排；任务丢失=重新
    提交），且**裸 404**（路径写错之类客户端 bug）必须继续响亮失败 ⇒ 判据要求
    「状态 404 **∧** 文案带 TASK_LOST_MARKER」。

    背景（2026-09-19 审计 F1）：旧实现把这条 404 当确定性失败记节点 streak ⇒ 与 409 同族，
    3 条就把**刚重启**的节点熔断整轮，还白耗 attempt 配额。
    """
    return (
        isinstance(e, DistError) and e.status == 404 and str(e.reason).startswith(TASK_LOST_MARKER)
    )


def unpack_container(raw: bytes) -> tuple[dict, dict]:
    """解结果容器（自动识别版本）→ (manifest, files)。

    v2（BCV2）files 值为 bytes；v1（旧 agent）值为 base64 str——下游
    validate_result/write_shard 双模兼容，勿假设其中一种。
    """
    frame = gzip.decompress(raw.lstrip(b" \t\r\n"))
    if len(frame) >= 8:
        (magic,) = struct.unpack_from(">I", frame, 0)
        if magic == PACK_MAGIC:
            return _unpack_bcv2(frame)
    container = json.loads(frame.decode("utf-8"))
    if not isinstance(container, dict) or not isinstance(container.get("files"), dict):
        raise DistError(0, "container missing files map")
    return container.get("manifest") or {}, container["files"]


# BCV2 魔数 'B''C''V''2' —— 与 tools/sim/pack-container.ts 逐字节一致的双语契约。
PACK_MAGIC = 0x42435632


def _unpack_bcv2(frame: bytes) -> tuple[dict, dict]:
    off = 4
    (hlen,) = struct.unpack_from(">I", frame, off)
    off += 4
    header = json.loads(frame[off : off + hlen].decode("utf-8"))
    off += hlen
    manifest = header.get("manifest") or {}
    files: dict[str, bytes] = {}
    for spec in header.get("files") or []:
        (nlen,) = struct.unpack_from(">H", frame, off)
        off += 2
        name = frame[off : off + nlen].decode("utf-8")
        off += nlen
        (dlen,) = struct.unpack_from(">Q", frame, off)
        off += 8
        if name != spec.get("name") or dlen != spec.get("len"):
            raise DistError(0, f"bcv2 entry mismatch: {name!r} (header said {spec!r})")
        files[name] = frame[off : off + dlen]
        off += dlen
    return manifest, files


def check_node_capabilities(
    args: object,
    node_id: str,
    nd: dict,
    *,
    stage_json: str | None = "",
    target_mode: str = "",
    option_low_rollout: bool = False,
    replan_ticks: int = 0,
) -> None:
    """节点能力握手（fail-closed）：缺能力位的旧 agent 一律拒派，绝不静默降级。

    四条契约（plan §5.2 / LC §4.6 / k5-rhythm / greedy-outcome-quota rev5）：
      · stageJsonSupport      —— 自定义关（旧 agent 会静默跑默认关）
      · decisionEventsSupport —— 事件门（旧 agent 会静默跑均匀 K）
      · decisionKSupport      —— K≠10（旧 agent 会静默按 K=10 跑）
      · greedyRolloutSupport  —— `?labelMode=greedy`（旧 agent 会静默跑成采样局，
        正是 o1-gq-* 前 9 轮 `bins` 全 0 的根因）
    只在对应能力被激活时检查；缺席 = 老课程逐字节不变。
    """
    ping = nd.get("ping") or {}
    if stage_json and not ping.get("stageJsonSupport"):
        raise DistError(
            0,
            f"node {node_id} 缺 stageJsonSupport 能力位（旧 agent）——"
            "stageJson 任务被拒；不降级（plan §5.2 能力握手）",
        )
    if bool(getattr(args, "decision_events", False)) and not ping.get("decisionEventsSupport"):
        raise DistError(
            0,
            f"node {node_id} 缺 decisionEventsSupport 能力位（旧 agent）——"
            "事件任务被拒；不降级（升级 agent 后自动加入）",
        )
    dk = int(getattr(args, "decision_k", 10))
    if dk != 10 and not ping.get("decisionKSupport"):
        raise DistError(
            0,
            f"node {node_id} 缺 decisionKSupport 能力位（旧 agent）——"
            f"K={dk} 任务被拒；不降级（升级 agent 后自动加入）",
        )
    if str(target_mode or "") == "defense" and not ping.get("targetModeSupport"):
        raise DistError(
            0,
            f"node {node_id} 缺 targetModeSupport 能力位（旧 agent）——"
            "intent target=defense 任务被拒；不降级（否则节点静默跑 nearest）",
        )
    # option 承诺时长（2026-12-03）：旧 agent 的 eval 分支不认 replanTicks，
    # 会静默跑默认 30 ⇒ 整批「120 拍承诺」的读数其实是 30 拍的，且看不出来。
    if int(replan_ticks or 0) > 0 and not ping.get("evalReplanSupport"):
        raise DistError(
            0,
            f"node {node_id} 缺 evalReplanSupport 能力位（旧 agent）——"
            f"replanTicks={int(replan_ticks)} 评估任务被拒；不降级（否则节点静默跑 30）",
        )
    if bool(getattr(args, "rollout_argmax", False)) and not ping.get("greedyRolloutSupport"):
        raise DistError(
            0,
            f"node {node_id} 缺 greedyRolloutSupport 能力位（旧 agent）——"
            "greedy 局被拒；升级 sampler-agent 后自动加入",
        )
    # P′-4c 集群 rollout（2026-12-01）：旧 agent 没有 option-low 分支，会拿
    # export-rl-rollout 跑（单层权重）⇒ 静默采错线。缺位一律拒派。
    if option_low_rollout and not ping.get("optionLowRolloutSupport"):
        raise DistError(
            0,
            f"node {node_id} 缺 optionLowRolloutSupport 能力位（旧 agent）——"
            "option-low 任务被拒；升级 sampler-agent 后自动加入",
        )


def cancel_task(base_url: str, auth_key: str, key: str, timeout: float = 3.0) -> bool:
    """POST /v1/cancel {key}；旧 agent / 404 / 网络错误一律 False（不抛）。

    调用方在**独立 daemon 线程**里跑：不继承 worker 的 `rollout:*` 断连 tag，
    否则 reaper 刚 `abort_active_requests` 过的作用域会把这条取消请求也拦掉。
    """
    old_tag = request_tag()
    set_request_tag("")
    try:
        status, _ = distribution.node_request(
            base_url.rstrip("/") + "/v1/cancel",
            auth_key,
            timeout,
            data=json.dumps({"key": key}).encode("utf-8"),
            headers={"Content-Type": "application/json"},
            method="POST",
        )
        return bool(status == 200)
    except NET_ERRORS:
        return False
    finally:
        set_request_tag(old_tag)


@dataclass(frozen=True, kw_only=True)
class FetchTaskSpec:
    """`fetch_task` 的参数对象（P0-3：把 33 个参数收成一个 frozen spec）。

    形状与 `PublishSpec` / `TrainSpec` 同规：**必填**项在前、协议旋钮全部带缺省；
    调用方只构造一次，传输层只认这个对象。新增旋钮 = 加一个字段（不再改签名），
    因此「某条腿漏传」会变成 mypy 的缺字段错误，而不是运行时少一个 URL 参数。
    """

    url: str
    auth_key: str
    iter_id: str
    wver: str
    stage: int
    seed: int
    max_ticks: int
    difficulty: str
    timeout: float
    mode: str | None = None
    kind: str = "rollout"
    # 标签/动作来源：`argmax`/`sampled` = BC v6 标签；`greedy` = RL greedy 分层采集。
    label_mode: str = ""
    replan: int = 0
    reward: str = ""
    course: str | None = None
    dodge: str = ""
    stage_json: str = ""
    lives_override: int | None = None
    player_level: int | None = None
    course_fp: str = ""
    # BC 语料任务（mode="bc"）的 God-AI 教师参数（export-godai-bc 透传）。
    wins: int | None = None
    near_miss_times: int | None = None
    abandon_event: threading.Event | None = None
    policy: str = "nn"
    decision_events: bool = False
    decision_k: int = 10
    skip_steel_only_shots: bool = False
    break_bricks_on_path: bool = False
    suppress_useless_fire: bool = False
    suppress_lead_miss_fire: bool = False
    opening_connect: bool = False
    corpus_fmt: str = "full"
    #: intent 执行器 target 规则（仅 mode=intent 的 hier-option rollout；空 = nearest）。
    #: 只有 defense 进 URL（旧 URL 逐字节不变）；agent 缺能力位时由
    #: `check_node_capabilities` fail-closed 拒派。
    target_mode: str = ""
    #: option 承诺时长（2026-12-03，仅 mode=eval 的 option 线）：0 = 执行器默认 30。
    #: 只有非 0 进 URL（`replanTicks=<n>`；旧 URL 逐字节不变）；agent 缺
    #: `evalReplanSupport` 能力位时 fail-closed 拒派（旧 agent 会静默跑 30）。
    #: 与 rollout 的 `replan` 分开：那个只进 export-intent-rollout，eval 侧不消费。
    replan_ticks: int = 0
    #: E1 诊断臂（2026-12-03，仅 mode=eval 的 intent-oracle）：不提交白名单，
    #: exec 跑全链 = God 副本。只激活时进 URL（`oracleNoFilter=1`；旧 URL 不变）。
    oracle_no_filter: bool = False
    #: E1 固定意图诊断臂（2026-12-03，仅 mode=eval 的 intent-oracle）：空 = 用 oracle。
    oracle_fixed_intent: str = ""
    #: option 纯委托诊断臂（2026-12-03，hier-option 线）：targetKind 恒 none。
    option_delegate: bool = False
    #: option 条件强制槽诊断臂（2026-12-03，hier-option 线）：`<when>:<slot>`。
    force_slot_when: str = ""
    #: option 条件强制意图诊断臂（2026-12-03，hier-option 线）：`<when>:<INTENT>`。
    force_intent_when: str = ""
    #: `race-gated` 的累计受压门（P'-6.3）：>0 才进 URL（缺省 URL 逐字节不变）。
    pressure_gate: float = 0.0
    #: `race-gated` 的预热窗口数（0 = 不预热）。
    pressure_warmup: int = 0
    #: 击杀轨迹诊断（2026-12-03）：每 500 拍记 killCount。
    kill_trace: bool = False
    #: opening 全局臂（2026-12-03）：已连通的关也接管。
    opening_all: bool = False
    #: opening 方案 C（只接管移动）。
    opening_move_only: bool = False
    #: opening 方案 A：只在连续 N 拍零位移时接管（0 = 关）。
    opening_stuck: int = 0
    #: P′-4c 集群 rollout：第二层（冻结 option 策略）的 sha 与桶 kind。
    #: 仅 mode=option-low 填；空 = 单层任务（其它所有 mode 逐字节不变）。
    option_wver: str = ""
    option_kind: str = "option"
    #: P′-4c α 扫描（2026-12-02）：eval-gate 的混合系数。None = 不发该参数（节点按
    #: 历史口径 0.5 跑，URL 逐字节不变）；非 None 才拼 `optionAlpha=<α>`。
    #: 节点必须持有 `optionLowAlphaSupport` 能力位，否则 trainer fail-closed 拒派
    #: （旧 agent 会把 0.5 硬编码进 argv ⇒ 静默产出别的一档的读数）。
    option_alpha: float | None = None
    on_key: Callable[[str], None] | None = None


def task_params(spec: FetchTaskSpec) -> dict:
    """spec → agent 的查询参数（只拼串，不发请求）。"""
    params = {
        "iterId": spec.iter_id,
        "wver": spec.wver,
        "stage": spec.stage,
        "seed": spec.seed,
        "maxTicks": spec.max_ticks,
        "difficulty": spec.difficulty,
    }
    if spec.mode:
        params["mode"] = spec.mode
    if spec.policy and spec.policy != "nn":
        params["policy"] = spec.policy
    if spec.kind != "rollout":
        params["kind"] = spec.kind
    if spec.label_mode:
        params["labelMode"] = spec.label_mode
    if spec.replan > 0:
        params["replan"] = spec.replan
    if spec.reward:
        params["reward"] = spec.reward
    if spec.dodge:
        params["dodge"] = spec.dodge
    if spec.stage_json:
        params["stageJson"] = spec.stage_json
        # 布局指纹（评审 R0-3 / LC §1.3）：agent resultCache 键并入该哈希，改 grid
        # 不改 stage id 不再静默复用旧局。agent 侧对收到的 stageJson 算同一 sha256。
        params["stageJsonHash"] = hashlib.sha256(spec.stage_json.encode("utf-8")).hexdigest()[:16]
    if spec.lives_override is not None:
        params["livesOverride"] = spec.lives_override
    if spec.player_level is not None:
        params["playerLevel"] = spec.player_level
    # R2 事件 rung：仅激活时透传（缺席 = 老 agent 照旧，老行为逐字节不变）。
    if spec.decision_events:
        params["decisionEvents"] = "1"
    # 决策周期 K：仅非默认值透传（缺席/10 = 老 agent 照旧，URL 逐字节不变）。
    if int(spec.decision_k) != 10:
        params["decisionK"] = str(int(spec.decision_k))
    # 推理规则 / hybrid opening / replay：仅激活时透传（缺席 = 老 agent 照旧）。
    if spec.skip_steel_only_shots:
        params["skipSteelOnlyShots"] = "1"
    if spec.break_bricks_on_path:
        params["breakBricksOnPath"] = "1"
    if spec.suppress_useless_fire:
        params["suppressUselessFire"] = "1"
    if spec.suppress_lead_miss_fire:
        params["suppressLeadMissFire"] = "1"
    if spec.opening_connect:
        params["openingConnect"] = "1"
    if spec.opening_all:
        params["openingAll"] = "1"
    if spec.opening_move_only:
        params["openingMoveOnly"] = "1"
    if spec.opening_stuck > 0:
        params["openingStuck"] = str(spec.opening_stuck)
    if str(spec.corpus_fmt or "full") == "replay":
        params["corpusFmt"] = "replay"
    if str(spec.target_mode or "") == "defense":
        params["targetMode"] = "defense"
    # option 承诺时长（2026-12-03）：仅非 0 透传（缺席 = 执行器默认 30，URL 逐字节不变）。
    if int(spec.replan_ticks) > 0:
        params["replanTicks"] = str(int(spec.replan_ticks))
    # E1 诊断臂：仅激活时透传（缺席 = 历史语义，URL 逐字节不变）。
    if spec.oracle_no_filter:
        params["oracleNoFilter"] = "1"
    if spec.oracle_fixed_intent:
        params["oracleFixedIntent"] = spec.oracle_fixed_intent
    if spec.option_delegate:
        params["optionDelegate"] = "1"
    if spec.force_slot_when:
        params["forceSlotWhen"] = spec.force_slot_when
    if spec.force_intent_when:
        params["forceIntentWhen"] = spec.force_intent_when
    # P'-6.3 压力门：只在显式给了时才进 URL（缺省 = 旧 URL 逐字节不变）。
    if float(spec.pressure_gate or 0) > 0.0:
        params["pressureGate"] = f"{float(spec.pressure_gate):g}"
    if int(spec.pressure_warmup or 0) > 0:
        params["pressureWarmup"] = str(int(spec.pressure_warmup))
    if spec.kill_trace:
        params["killTrace"] = "1"
    # P′-4c：第二层只在该 mode 存在；缺席 = 旧 URL 逐字节不变。
    if spec.option_wver:
        params["optionWver"] = spec.option_wver
        params["optionKind"] = spec.option_kind or "option"
    # P′-4c α 扫描：只在显式给出时拼（None = 旧 URL 逐字节不变）。
    if spec.option_alpha is not None:
        params["optionAlpha"] = f"{float(spec.option_alpha):g}"
    if spec.course_fp:
        params["courseFp"] = spec.course_fp
    # v5 多课程：任务自报课程——agent 按 (course, kind) 取权重桶。缺省走进程级身份
    # （旧训练侧不传 → 空串桶，行为与改造前一致）。
    course = course_name_of() if spec.course is None else spec.course
    if course:
        params["course"] = course
    if spec.wins is not None:
        params["wins"] = spec.wins
    if spec.near_miss_times is not None:
        params["nearMissTimes"] = spec.near_miss_times
    if spec.on_key is not None:
        # 参数按**名字**进 `TaskKeySpec`（参照 `params` 的 camelCase 键）：9 个开关曾经是
        # 相邻同型的字符串位置位 —— 错一格不报错，只是键少一段（取消帧打不中这一局）。
        spec.on_key(
            task_key(
                TaskKeySpec(
                    iter_id=spec.iter_id,
                    mode=str(params.get("mode", "rollout")),
                    kind=str(params.get("kind", "rollout")),
                    stage=spec.stage,
                    seed=spec.seed,
                    stage_json_hash=str(params.get("stageJsonHash", "")),
                    course_fp=str(params.get("courseFp", "")),
                    decision_events=str(params.get("decisionEvents", "")),
                    decision_k=str(params.get("decisionK", "")),
                    label_mode=str(params.get("labelMode", "")),
                    skip_steel_only_shots=str(params.get("skipSteelOnlyShots", "")),
                    break_bricks_on_path=str(params.get("breakBricksOnPath", "")),
                    suppress_useless_fire=str(params.get("suppressUselessFire", "")),
                    suppress_lead_miss_fire=str(params.get("suppressLeadMissFire", "")),
                    opening_connect=str(params.get("openingConnect", "")),
                    corpus_fmt=str(params.get("corpusFmt", "")),
                    target_mode=str(params.get("targetMode", "")),
                    option_weight_sha=str(params.get("optionWver", "")),
                    option_alpha=str(params.get("optionAlpha", "")),
                    replan_ticks=str(params.get("replanTicks", "")),
                )
            )
        )
    return params


def fetch_task(
    spec: FetchTaskSpec, *, request: Callable[..., tuple[int, bytes]] | None = None
) -> tuple[dict, dict]:
    """获取一局结果 → (manifest, files)；失败抛 DistError。

    mode='eval' 请求干净评估局（agent 端贪心 runner、无 shards）；仅对 ping 返回
    evalSupport=true 的节点使用——旧 agent 会静默忽略该参数跑成采样局。

    kind（M8）：'intent' 请求意图权重桶（意图 RL rollout 走 export-intent-rollout.ts）。
    replan（M8）：意图 rollout 的 replan cadence（0=不传）。
    reward（goal-nn 卡 A2）：玩具奖励臂覆盖（''=不传，导出器按 stage 解析默认）。
    dodge（goal-nn 卡 A3）：dodge 模式覆盖（''=不传，导出器按 stage 解析默认）。

    stage_json / lives_override / player_level（M1d，plan/rl-training-config.md §5.2）：
    课程自定义关透传参数（远端 export-rl-rollout --stage-json/--lives-override/
    --player-level）。stageJson 非空时只派给 ping.stageJsonSupport=true 的节点
    （旧 agent 不认识该参数会静默丢弃跑默认关——数据污染，绝不降级）。

    缺省 **sync**（不带 x-async）：agent 跑完直接在同一连接回整包。timeout 必须
    覆盖整局墙钟（arena2 ~1s；经典关可到数十秒）——短超时会把同步请求误杀。

    仍走 x-async+轮询的例外：
      · abandon_event 非 None（竞速输家）——轮询阶段可在 all_settled 时立刻放弃；
        sync 长连接无法中断，会把注定丢弃的局等满。
      · 环境变量 DIST_TASK_ASYNC=1（运维强制旧异步路径 / WAN 抖动排查）。
    """
    request = request or distribution.node_request
    url, auth_key = spec.url, spec.auth_key
    params = task_params(spec)
    qs = urllib.parse.urlencode(params)
    base = url.rstrip("/")
    started = time.monotonic()
    try:
        use_async = spec.abandon_event is not None or os.environ.get("DIST_TASK_ASYNC") == "1"
        hdrs = {"x-async": "1"} if use_async else None
        status, body = request(f"{base}/v1/task?{qs}", auth_key, spec.timeout, headers=hdrs)
        if status == 202:
            return _poll_result(
                base,
                auth_key,
                params,
                spec.timeout - (time.monotonic() - started),
                abandon_event=spec.abandon_event,
            )
        if status == 200:
            return unpack_container(body)
        raise DistError(status, body[:300].decode("utf-8", "replace"))
    except urllib.error.HTTPError as e:
        raise DistError(
            e.code,
            e.read()[:300].decode("utf-8", "replace"),
            transient=e.code in TRANSIENT_HTTP_STATUS,
        ) from e
    except DistError:
        raise
    except OSError as e:
        # 传输层瞬断：连接被重置（WinError 10054）/超时/对端关闭 —— 节点可能只是满负荷。
        # 标记 transient 由调用方背压重排，不当节点故障（2026-09-19：满负荷集群下
        # 一瞬 10 次 10054 曾把 6 个节点全部熔断，评估份额静默全落本地）。
        raise DistError(0, f"task fetch failed: {e}", transient=True) from e
    except Exception as e:
        # 其余非 DistError（损坏容器解包错等确定性错误）不标 transient：重试没有意义，
        # 真实原因保留在 message 里。
        raise DistError(0, f"task fetch failed: {e}") from e


#: `_poll_result` 预算的**下限**（生产语义：防住「预算小到没意义」的调用）。
#: 独立成模块常量而非内联 `max(1.0, …)`，是为了让用例能把它调到「毫秒级」而**不改判据**：
#: 「未置位 ⇒ 持续轮询到预算耗尽」这条断言与预算绝对长度无关，但预算就是那些用例的
#: 固有墙钟（2026-09-29，§43：`tests/common/test_dist_common_poll.py` 两例共 ~1s 全花在跑满下限）。
POLL_MIN_BUDGET_SEC = 1.0


def poll_query_params(params: dict) -> dict:
    """轮询键参数（与提交端 taskKey 同配方；纯函数，单测直接对拍）。"""
    qparams = {
        "iterId": params["iterId"],
        "stage": params["stage"],
        "seed": params["seed"],
    }
    # mode/kind 必须与提交端 key 配方一致（agent 的 result key = iterId:mode:kind:stage:seed）——
    # 意图 rollout（kind=intent）不传则轮询落空 404（实测教训）。
    if params.get("mode"):
        qparams["mode"] = params["mode"]
    if params.get("kind"):
        qparams["kind"] = params["kind"]
    # stageJsonHash 必须进轮询键（agent resultCache key 含布局指纹，M1d）
    if params.get("stageJsonHash"):
        qparams["stageJsonHash"] = params["stageJsonHash"]
    # courseFp 必须进轮询键（agent resultCache key 含课程血缘，D14）
    if params.get("courseFp"):
        qparams["courseFp"] = params["courseFp"]
    # 决策门分量必须进轮询键（agent resultCache key 含 `:de1` / `:k<N>` 后缀，
    # 提交端与轮询端同配方——漏传 = 同上键永远找不到任务，2026-10-07 审计修复：
    # decisionEvents 此前漏在这一层，事件课程的 async 竞速副本必 404）。
    if params.get("decisionEvents"):
        qparams["decisionEvents"] = params["decisionEvents"]
    if params.get("decisionK"):
        qparams["decisionK"] = params["decisionK"]
    # v6 BC：labelMode 进提交端 taskKey 后缀，轮询端必须同配方（否则 async 必 404）。
    if params.get("labelMode"):
        qparams["labelMode"] = params["labelMode"]
    # intent target 规则：agent taskKey 含 `:tmdefense` 后缀，轮询端必须同配方。
    if params.get("targetMode"):
        qparams["targetMode"] = params["targetMode"]
    # P′-4c 集群 gate/rollout：agent taskKey 含 `:ow<16>` 后缀，轮询端必须同配方
    # （漏传 = 提交键 ≠ 轮询键，async 路径必 404）。
    if params.get("optionWver"):
        qparams["optionWver"] = params["optionWver"]
    # α 扫描：agent taskKey 含 `:oa<α>` 后缀，轮询端必须同配方（漏传 = async 必 404）。
    if params.get("optionAlpha"):
        qparams["optionAlpha"] = params["optionAlpha"]
    return qparams


def _poll_result(
    base_url: str,
    auth_key: str,
    params: dict,
    budget: float,
    poll_s: float = 3.0,
    abandon_event: threading.Event | None = None,
) -> tuple[dict, dict]:
    """轮询 GET /v1/result 直到取包/失败/超时。budget 秒内传输瞬断一律重试。

    只有网络调用本身受瞬断重试保护；容器解包与非预期状态码是确定性错误，
    必须立即抛出真实原因——绝不能被重试逻辑吞成误导性的 deadline exceeded。
    abandon_event（2026-09-06，竞速收尾洞修复）：置位 = 本轮全部任务已结算，
    本副本必是竞速输家（结果注定被丢弃）→ 立即放弃，trainer 不再等慢节点把
    注定丢弃的局跑完（实测输家副本曾拖住发布 4.5 分钟）。
    """
    qs = urllib.parse.urlencode(poll_query_params(params))
    deadline = time.monotonic() + max(POLL_MIN_BUDGET_SEC, budget)
    while True:
        if abandon_event is not None and abandon_event.is_set():
            raise DistError(0, "abandoned: all tasks settled — race-loser copy dropped")
        remain = deadline - time.monotonic()
        if remain <= 0:
            raise DistError(0, "async result deadline exceeded (game still running on node?)")
        try:
            status, body = distribution.node_request(
                f"{base_url}/v1/result?{qs}", auth_key, timeout=min(20.0, remain)
            )
        except urllib.error.HTTPError as e:
            detail = e.read()[:300].decode("utf-8", "replace")
            if e.code == 500:
                # 局失败已被 agent 一次性消费；trainer 照常回队重试（可能换节点）
                try:
                    msg = json.loads(detail).get("error", detail)
                except ValueError:
                    msg = detail
                raise DistError(500, str(msg)) from e
            if e.code == 404:
                # 文案前缀 = TASK_LOST_MARKER（单一来源）：客户端据此判定「重启/清场丢包」，
                # 与「裸 404 = 路径写错」区分开。
                raise DistError(404, f"{TASK_LOST_MARKER} (restart/purge): {detail}") from e
            raise DistError(e.code, detail) from e
        except NET_ERRORS:
            # 瞬断（休眠/SSH 重连/隧道抖动）：结果仍在节点缓存里，睡一下继续拉。
            # 窄捕：解包/记账里的程序员错不许伪装成「节点慢」而重试到 deadline。
            if time.monotonic() >= deadline:
                raise
            time.sleep(min(poll_s, max(0.5, deadline - time.monotonic())))
            continue
        if status == 200:
            return unpack_container(body)
        if status == 202:
            time.sleep(min(poll_s, remain))
            continue
        raise DistError(status, body[:300].decode("utf-8", "replace"))


def validate_eval_result(manifest: dict, expected_wver: str) -> str | None:
    """干净评估局的轻量校验：无 shards，仅对账 wver、模式回显与关键字段。"""
    if not isinstance(manifest, dict):
        return "manifest is not an object"
    if manifest.get("wver") != expected_wver:
        return f"wver mismatch: got {manifest.get('wver')!r}"
    if manifest.get("mode") != "eval":
        return f"mode echo mismatch: got {manifest.get('mode')!r} (old agent ran sampled game?)"
    for k in ("outcome", "ticks", "win", "stage", "seed"):
        if k not in manifest:
            return f"missing field {k!r}"
    return None
