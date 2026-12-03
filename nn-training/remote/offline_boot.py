# ════════════════════════════════════════════════════════════════════════════════
# 生成物 —— 不要手改这个文件。
# 源码 = remote/_offline_boot/*.pyfrag（按 tools/build_offline_boot.py 的 PARTS 顺序拼接）。
# 重建： python nn-training/tools/build_offline_boot.py
# 对账： python nn-training/tools/build_offline_boot.py --check
# ════════════════════════════════════════════════════════════════════════════════
# ═══ part 1/12: 01_front — 门面：模块 docstring / imports / 交付面转发（PEP 562） ═══
"""remote/offline_boot.py — 全离线训练 notebook 的运行时（`ipynb/battle.offline.ipynb`）。

**离线模式与在线模式的分工**（用户口径 2026-09-19）：

  在线：hub 每个 it 派活给 rollout 集群（语料/权重每轮传），本机训练循环原地等结果；
  离线：本机只导出**一个整段任务包**（`task-<课>.zip` = 计划 + 课程 + 起点权重 + 动量 +
        同 commit 的代码 + TS 运行时），云机拿过去**自主跑完整段**，产物按回传开关处置。

调用契约（cell 侧；与 `remote/notebook_boot.py::run` 同形）：

    import offline_boot
    raise SystemExit(offline_boot.run(CFG, _log, _secret, _keepalive_stop))

三步曲（顺序即需求）：

  1. **先连 hub**（best-effort）：能通就 `GET /offline/task-pack?course=<课>` 取整段任务包
     ——包本来就躺在 hub 的 `<traj-root>/<课>/task-<课>.zip`（控制台导出的就是它），
     这里只是把**同一个文件**按 HTTP 递出去，不造第二份真相；
  2. **连不上就等人上传**：轮询工作目录/挂载点找 `task-*.zip`（Colab 可弹上传框、
     Kaggle 挂数据集），到点还在等就**响亮退出**并打印「去控制台导出 → 上传到本机」；
  3. **拿到包就跑**：包里的 `code.zip` 解到 `CODE_DIR` 进 `sys.path`，然后走
     `remote.run_loop --bundle` —— 与云端 worker **字面同一条**训练链（不另写一份）。

**实时回传**（`CFG["live_backfeed"]`，缺省 True）：把 hub 地址与 token 交给 run_loop 的
产物补传腿（每轮 best-effort 推、`delivered.json` 记账、永不影响训练）。关掉则
`--no-deliver`：跑完统一打 `deliver-<课>.zip`，用户下载后到控制台导入。

**hub 取包有重试上限**（`CFG["hub_tries"]`，缺省 10；用户口径 2026-09-23）：连试这么多轮
还没拿到包（hub 没导出 / 抖动 / 鉴权错都算），**不再碰 hub**，转入「等上传」模式并响亮说明
——否则云机只会把整个 `wait_pack_sec`（缺省 30 分钟）耗在轮询上，而会话时间是花钱买的。
注意「取包」与「起隧道」是两回事：上限只管前者，后者按下面的规则单独判。
**上传框排在上限之后**（用户口径 2026-10-04）：Colab 的上传框（`files.upload()`）会**阻塞**
在交互上——第一次取包失败就弹，等于把「hub 正在导包、稍后自动取到」这条路一刀切断（现场：
hub 刚说「已替你触发一次重导，稍后重试」，下一行就是框）。所以只有 hub 试满上限（或根本没
配 hub）才弹一次；等它期间照样每轮扫落点，用户随时手动传上来的包都不会漏。

**Kaggle 上不使用 tailscale**（用户口径 2026-09-23）：平台容器既不给 NET_ADMIN 也换不得
网络命名空间，而 userspace 引导会把进程代理改写成只转发 Tailscale IP 的代理——2026-09-17
的 Kaggle 事故就是这么发生的（代理改写后平台 Secrets 够不着）。所以 `is_kaggle()` 为真时
**跳过全部 tailscale 步骤**：不起隧道、也不把 tailnet IP 当候选（那种地址没有隧道必然不通）。

**中途取回**（`package_partial`）：会话到点/被回收时，产物目录里已经有 `LATEST.zip`
（每次 checkpoint 刷新）——本函数把它复制成控制台习惯的 `deliver-<课>.zip`，人下载后
「导入产物」即可（与跑完时同一个名字、同一个导入路径）。

**为什么本模块顶部不 import `remote.*`**：它在**拿到任务包之前**就要干活——那时
`code.zip` 还没进 `sys.path`，`remote` 包根本不存在（中途取回那条路也一样：包可能还没下来，
而产物已经在盘上）。索引名/代码名因此在这里各留一份常量（有测试盯着与 `remote/bundle.py`
逐字相同），读索引只用 `zipfile` + `json`。**产物包名与交付物打包/课程路径（交付面）**住在
兄弟文件 `remote/offline_deliverable.py`：notebook 把它与本模块一起从 raw 拉取，本模块经
`_load_deliverable()` 延迟装载、`__getattr__` 转发（S5 第十四刀）。`tailscale_boot` 按
`notebook_boot` 的做法双路加载（包内 `remote.tailscale_boot` 或顶层的 `tailscale_boot`）。
"""

from __future__ import annotations

import hashlib
import http.client
import importlib
import io
import json
import math
import os
import re
import shutil
import subprocess
import sys
import threading
import time
import types
import urllib.error
import urllib.parse
import urllib.request
import uuid
import zipfile
from collections.abc import Callable, Iterator, Mapping
from pathlib import Path
from typing import Any, NamedTuple, Protocol

# ── 交付面（S5 第十四刀）住兄弟文件 `remote/offline_deliverable.py` ────────────────────
# notebook 把它与 `offline_boot.py` / `tailscale_boot.py` 一起从 GitHub raw 拉进同一目录
# （名单见 `ipynb/battle.offline.ipynb` 引导格）；仓库/包内形态回落到
# `remote.offline_deliverable`。本模块顶层不得 import `remote.*`（standalone 守卫），
# 也不能在顶层 import 兄弟文件（仓库形态下没有那个顶层模块名）⇒ **延迟装载 + 门面转发**。
_DELIVERABLE_NAMES = (
    "requested_courses",
    "courses_of",
    "_split_course_names",
    "course_work_dir",
    # ★ 2026-10-14（`plan/offline-local-disk-first` §3.2）：两个根 + 恢复腿的原语住交付面模块
    # （standalone：产物根的判据与包名/三件名同源，不跨文件各写一份）。
    "net_root",
    "net_artifacts_dir",
    "local_root_path",
    "resolve_local_root",
    "artifact_need_bytes",
    "ARTIFACT_BYTES_PER_ROUND",
    "SEGMENT_ROUNDS_DEFAULT",
    "ARTIFACT_MIN_FREE_RATIO",
    "backup_ready",
    "install_backup",
    "WEIGHTS_NAME",
    "OPT_TAR_NAME",
    "LOCAL_ROOT_ENV",
    "DEFAULT_LOCAL_PARENT",
    "LOCAL_ROOT_NAME",
    "BACKUP_DIR_NAME",
    "download_dir",
    "package_deliverable",
    "_partial_last_it",
    "package_partial",
    # ★ 2026-10-17（`plan/offline-backfeed-resilience` §5 / 期望 4）：一键打包待回传产物
    # （两态判据表）+ 包内元信息 `IMPORT_META.json`。notebook 底部那格从 `package_partial`
    # （只有一个包）改走它（整段 + 读数）。
    "package_pending",
    "deliver_meta",
    "deliver_pack_name",
    "write_deliver_zip",
    "ALL_ZIP",
    "LATEST_ZIP",
    "PARTIAL_CANDIDATES",
    "LATEST_ROW_NAME",
    "IT_PREFIX",
    "METRICS_NAME",
    "EVAL_LOG_NAME",
    "WEIGHTS_ALT_NAME",
    "IMPORT_META_NAME",
    "IMPORT_META_MAGIC",
    "_COURSE_NAME_RE",
)


def _load_deliverable() -> Any:
    """交付面模块：引导目录里的兄弟文件优先（与会话刚刷新的本模块同源），包内兜底。"""
    for _name in ("offline_deliverable", "remote.offline_deliverable"):
        try:
            return importlib.import_module(_name)
        except ImportError:
            continue
    raise ImportError(
        "找不到 offline_deliverable（notebook 拉取名单缺它？重新打开最新 notebook；"
        "或用任务包里的代码引导）"
    )


def _load_land_provider() -> Any:
    """整份供者模块（`remote/land_provider`）：引导目录里的兄弟文件优先，包内兜底。

    单独一个 loader（不复用 `_load_deliverable`）：它是**可选**依赖——老 notebook 的引导格
    没拉 `land_provider.py`，那时包装照打、权重是原件，只多一行响亮说明（绝不 ImportError）。
    """
    for _name in ("land_provider", "remote.land_provider"):
        try:
            return importlib.import_module(_name)
        except ImportError:
            continue
    raise ImportError(
        "找不到 land_provider（notebook 引导格没拉它？）—— 包内权重将是回传件"
    )


def package_pending_full(
    cfg: dict,
    log: Callable[[str], None],
    *,
    courses: list[str] | None = None,
    full_for: Callable[[Path, int], dict[str, Path]] | None = None,
) -> list[Path]:
    """一键打包待回传产物（**门面 + 整份注入**；真正的打包逻辑在交付面模块）。

    名字里的 `_full` 不是装饰：`package_pending` 本体（及其唯一定义）住在
    `offline_deliverable`（`test_offline_deliverable_split` 钉住「定义唯一」），本函数只把
    **整份提供者**绑上去，再调它。

    为什么注入放在这里（2026-10-22，`plan/offline-full-weights-backup` §7-Q5）：落地器
    `remote/land_provider` 是 L2（它要 import L1 的 `weights_standard`/`opt_standard`），而交付面
    `offline_deliverable` 是 L0（被 `hub.store_offline` L1 直接 import）——在 L0 里 import 它
    就是向上边（`tests/test_remote_dag.py`）。本模块是 standalone 引导文件，**延迟 import 允许**。

    代价：这个 cell 是人点一下坐着等的 ⇒ 落地失败**连续 3 轮就停试**（`land_provider.MAX_FAILURES`），
    断链不会变成 O(n²) 的扫读等待；包照出、原件不丢。
    """
    if full_for is None:
        full_for = _landing_provider(cfg, log)
    packs: list[Path] = BOOT.load_deliverable().package_pending(
        cfg, log, courses=courses, full_for=full_for
    )
    return packs


def _landing_provider(cfg: dict, log: Callable[[str], None]) -> Any:
    """`cfg` → 整份提供者（blob 根从 `work_dir` 推；拿不到模块 ⇒ `None` = 旧行为）。"""
    try:
        land = BOOT.load_land_provider()
    except ImportError as e:
        log(f"[pack] {e}（包内权重是回传件：本机可解，换机需要基准）")
        return None
    work_dir = str(cfg.get("work_dir") or "").strip()
    return land.provider(
        blob_roots=land.blob_roots_of(work_dir) if work_dir else [], log=log
    )


def __getattr__(name: str) -> Any:
    """门面（PEP 562）：交付面的名字转发到 `_load_deliverable()`——名字是契约，位置不是。

    只转发 `_DELIVERABLE_NAMES` 闭集（其余名字照常 `AttributeError`，别把打错的属性喂给
    交付面）；要 patch 交付面的行为请打 `offline_deliverable.<名>`——门面只改副本（本仓纪律）。
    """
    if name in _DELIVERABLE_NAMES:
        return getattr(BOOT.load_deliverable(), name)
    raise AttributeError(f"module {__name__!r} has no attribute {name!r}")

# ═══ part 2/12: 02_consts — 常量与超时：包名 / 端点 / 心跳与打点预算 / 取包超时 / opener ═══

#: 「这一发没答」的真失败形态（控制面小 JSON / HTTPError 正文读面共用；`common.errors.NET_ERRORS`
#: 的 standalone 版 —— 本文件不得 import 本仓代码）：`OSError` 盖 URLError / 超时 / TLS / socket，
#: `HTTPException` 是状态行或体被截断，`ValueError` 是 URL / 头拼不对。**4xx/5xx 不算**（那是「有答」，
#: 走 `HTTPError` 分支）。程序员错（`AttributeError` / `KeyError`）不落这个集：把它读成「连不上」
#: 会让「hub 时好时坏」永远盖住一个真 bug。
_BOOT_NET_ERRORS: tuple[type[BaseException], ...] = (
    OSError,
    http.client.HTTPException,
    ValueError,
)

#: 任务包索引名 / 代码件名 / 包身份 magic —— 与 `remote/bundle.py` 逐字相同（测试守）。
BUNDLE_INDEX = "tools.task.json"
CODE_NAME = "code.zip"
BUNDLE_MAGIC = "battle2-task-bundle"

#: 解包目录（与 notebook_boot 的 `CODE_DIR` 同值：同一个进程里两份引导不打架）。
CODE_DIR = "/tmp/worker-code"

#: 引导模块自述指纹（**只给 notebook 加载后打日志用**，不参与任何逻辑）：磁盘 sha 只说明
#: 「文件刷新成功」，说不了「内存里跑的哪一份」—— 2026-09-25 真机事故里两者恰好相反
#: （磁盘已是新版、`sys.modules` 里还是 08:09 那版，于是「看着新的、跑着旧的」）。
#: notebook 打 `getattr(offline_boot, "BOOT_SELF", "<missing>")`，旧模块会显示 `<missing>`。
#: **改本文件时把末位 +1**（纯人读约定，没有代码读它做判断）。
BOOT_SELF = "boot-2026-11-29b"

#: 产物目录的三件「续跑真值」（与 `remote/artifacts.py::ArtifactStore` 逐字相同；测试守）。
#: 三件齐全 = 本机有可续跑的产物（plan/offline-rerun-local-first §3 的判据）。
PLAN_NAME = "plan.json"
MANIFEST_NAME = "manifest.json"
STATE_NAME = "state.json"
#: TS 运行时树 / 运行时 zip（与 `bundle.TS_TREE_NAME` / `protocol.TS_CODE_NAME` 逐字相同）。
TS_TREE_NAME = "ts_code"
TS_CODE_NAME = "ts_code.zip"

#: 离线**任务清单 / 租约**端点（与 `common/protocol.py` 逐字相同；**本模块不得 import
#: `remote.*`**：包到手之前那个包还不存在）。清单协议版本与租约时长同理（测试守逐字相同）。
#: 为什么 cloud 侧也要有一份：`offline_boot.py` 是 notebook 每次会话从 GitHub raw 刷新的那份，
#: 而 hub 可能在**更旧**的机器上跑（老 hub 没有清单端点）⇒ 兼容必须靠运行时降级，不能靠一起发版。
OFFLINE_TASKS_PATH = "/offline/tasks"
OFFLINE_CLAIM_PATH = "/offline/claim"
OFFLINE_HEARTBEAT_PATH = "/offline/heartbeat"
OFFLINE_RELEASE_PATH = "/offline/release"
OFFLINE_PROGRESS_PATH = "/offline/progress"
#: push 腿的**本地**进度面文件名（`{seq, at, kind, it, done, total}`）。
#: 与 `common/protocol.OFFLINE_PUSH_PROGRESS_NAME` 逐字相同（本文件是 notebook 从 GitHub raw
#: 刷的那份，不能在顶层 import 仓内包；两字串由 `tests/remote/test_offline_boot_push.py` 钉住）。
OFFLINE_PUSH_PROGRESS_NAME = "progress.json"
#: **续跑锚点两条端点**（与 `common/protocol.py::OFFLINE_RESUME_PATH` /
#: `OFFLINE_RESUME_BLOB_PATH` 逐字相同；对账用例 `tests/common/test_offline_task_queue.py`）：
#: 前者递元信息（`it`/指纹/来源），后者递那一轮的**字节**
#: （`?it=N&name=weights.json|opt.tar|row.json`）。
#: ★ 2026-10-14 事故（plan/offline-segment-restart §1.3）：三件的字节曾经也从**元信息**那条取 ——
#: hub 按**路径等值**分派（`hub/http_face.py:425/427`），`?it=&name=` 被整个忽略 ⇒ 每次拿回那段
#: 55KB 元信息 JSON ⇒ `run_loop` 的指纹闸判「传输损坏」丢弃 ⇒ **锚点在云机侧 100% 失效**且不报错。
#: 两条路径必须分开写；hub 那边另加了「元信息路径带 `name=` ⇒ 400」的响亮门。
OFFLINE_RESUME_PATH = "/offline/resume"
OFFLINE_RESUME_BLOB_PATH = "/offline/resume/blob"
OFFLINE_QUEUE_VERSION = 1
OFFLINE_LEASE_TTL_SEC = 900
#: **派发协议版本**（★M1b / plan/worker-type-dispatch-model §1.5.2-P0-4）：claim 必须带
#: `?proto=2`。新 hub 对缺它的请求一律 409（`busy:true` + `proto_required:2`）——所以这个
#: 常量不是「能力声明」，是**入场券**：漏了它本会话什么都领不到（会响亮地打一行日志）。
OFFLINE_CLAIM_PROTO = 2
#: 本机 worker 身份的落点（`<work>/.worker-id`）：**持久化** ⇒ cell 中断后重跑不会被**自己**
#: 留下的租约挡在门外（hub 判 `mine` 直接续上；评审 G1）。
WORKER_ID_NAME = ".worker-id"
#: 产物根的**课程身份**标记（`<dest>/.course-name`，一行课程名）。
#:
#: 为什么需要它（2026-11-22 现场）：产物根是**机器级**的（`CFG.local_root` 单课不加课程层），
#: 而 `CFG.course` 留空时「跑哪门课」是 hub 每次重启后才派的。g10-press 跑到 it331 被停课，
#: 云机重启后 hub 派 g9-def ——「本机优先」只看三件齐不齐 ⇒ 拿 g10-press 的 plan/manifest
#: 续训，`--hub-course g9-def` 把别人的轮次报到了 g9-def 账上。**「本机优先」的前提是同一门课**，
#: 这个标记就是那个前提的正身（不受课程文件编辑影响；没有它的老产物根退回 `course_fp` 对账）。
LOCAL_COURSE_NAME = ".course-name"
#: 任务包里的课程全文（与 `remote.bundle.COURSE_NAME` 逐字相同）——`course_fp` 缺失时的身份兜底。
COURSE_NAME = "course.jsonc"
#: ★M5（需求 7）：空档领 BC 作业的轮询节拍（秒）——包内 `worker_loop` 的 peek 间隔。
BC_POLL_SEC = 5.0
#: ★M5：没有 BC 可领时最多转多久就回来（秒）。有活时它跑完为限（`once=True`）：
#: 这段时长是**阻塞**的，所以给个小上限，别让一个空转的 BC 轮询把课程轮回拖住。
BC_TAKE_IDLE_SEC = 60.0

#: 心跳周期（秒）：租约 900s ⇒ 60s 一跳留了 15 次补跳的余量（网络抖动 / 长轮之间）。
HEARTBEAT_SEC = 60.0
#: ★M3 / Q2：**轮内打点**的时间节流（秒）——「每 M 秒最多一句」，M ≤ 300s。hub 的 hold
#: 活性只看 `last_progress_at`（缺省 900s 无进度 = stale ⇒ 别的盘可自动接管），而心跳只刷
#: TTL（§68：心跳活、进度死）。取 240s：丢两三拍也还在 900s 以内，日志上每小时 ~15 行。
PROGRESS_MIN_INTERVAL_SEC = 240.0
#: 打点 POST 的超时（秒）：它是「顺手报一句」，绝不能把训练卡住（超时即放弃，下一拍再试）。
PROGRESS_TIMEOUT_SEC = 5.0
#: 连丢这么多拍 ⇒ **降频**（不是停打点；见 `install_progress_pinger` 的为什么）。
#: 2026-10-16（评审 F1 / plan §2.2-2）：旧口径是「连丢 3 拍永久哑」，而抖动盖住 ~1 分钟就够了
#: ⇒ hub 900s 后判 hold stale ⇒ 权重到了也不推活动起点（现场「进度冻在 it125」的一半成因）。
PROGRESS_FAIL_LIMIT = 3
#: 降频窗（秒）：按连丢次数取，封顶最后一档；**下一个成功即复位**。
PROGRESS_COOLDOWN_SEC = (240.0, 480.0, 900.0)
#: `iter`（采集局）这族**日志行**的最短间隔（秒）：口径与 `common/game_watch.PROGRESS_LOG_SEC`
#: / `ppo/engine.py` 的 HB_SEC 同一个「每分钟一句」。2026-10-29 用户口径（log 瘦身）：一轮 239 局
#: 的采集只要 3s，而 `should_log_progress` 的 25% 一桶会打 5 行（1/94、31/124、93/186、180/239、
#: 239/239）——它们说的同一件事已经写在轮末那行（`进度=239/239 games settled`）。
#: 实现：**换轮即重置窗口且第一条不打**（那条必然是 `1/94`）⇒ 3s 的一轮 0 行；真跑超一分钟的
#: 一轮仍然每分钟 1 行（长了要看得见活着）。`should_log_progress` 照旧先过（25% 桶/换阶段）。
#: ⚠ 只管**日志行**：发报仍按 `PROGRESS_MIN_INTERVAL_SEC` 走（「发不发」只有一处决定，
#: 上报口永远只报事实）。
ITER_LOG_MIN_SEC = 60.0
#: 打点层在 `sys.modules` 里的注册名（与 `common/progress_hook.HOOK_NAME` 逐字相同；测试守——
#: 本模块不许 import 本仓代码，理由见文件头）。快照侧（`plan_run` / `iter_rollout`）就靠这个
#: 名字找到这一层：`common/progress_hook.report(kind, it=…, done=…, total=…)`。
PROGRESS_HOOK_NAME = "bcity_offline_progress"

#: 角色头（与 `common/protocol.py::ROLE_HEADER` / `ROLE_HEADER_VALUE` 逐字相同；测试守——
#: 本模块**不得 import `remote.*`**，理由见文件头）。
#:
#: ★ 2026-09-25（plan/online-offline-role-routing §7.0.1 #2）：跑本 notebook 的云机**天生
#: 就是离线盘** —— 它自报这一条，hub 才认得出「离线盘在线」（`/admin/queue` 的
#: `offline_disk` 读数），也才拦得住别人拿走离线课的任务包（与 job 腿共用同一份归属判据）。
#: 这是**这块盘的身份**，不是「每门课一个开关」：不因此要求 ipynb 填课程名
#: （`requested_courses` 空 ⇒ 照旧走 `/offline/tasks` 清单发现）。
ROLE_HEADER = "X-Battle-Offline"
ROLE_HEADER_VALUE = "1"


def _headers(token: str) -> dict[str, str]:
    """hub 请求头：口令 + **身份**（`X-Battle-Offline`，见 `ROLE_HEADER` 的理由）。

    所有 hub 调用（探活 / 取包 / 续跑锚点 / 代码 / 清单 / 租约 / 补传）都走它：少一处
    就等于那一次「这块盘没报名」，而漏掉的后果是**静默**的（读数少一个、包可能被别处拿走）。
    """
    return {"Authorization": "Bearer " + token, ROLE_HEADER: ROLE_HEADER_VALUE}
#: 清单轮询的缺省间隔（秒）——`CFG.queue_poll_sec`（与等包轮询同档）。
DEFAULT_QUEUE_POLL_SEC = 15.0

#: **清单端点连不上**时的等待窗口（秒）——`CFG.hub_wait_sec`。
#: 为什么需要它（2026-11-20 事故）：Kaggle 排队 30h 后开机的头几秒，hub 解析失败
#: （`[Errno -2] Name or service not known`）；旧行为是**第一次取清单失败就 SystemExit**，
#: 整场会话 5 秒判死，而 kernel 还活着继续烧 TPU 配额。连不上是**网络态**，不是配置错误：
#: 开机 DNS 未就绪 / 隧道或 hub 刚重启都会这样，等几拍往往自己就好。所以这里给一个
#: 独立窗口（不占 `idle_wait_sec`：我们还**不知道**有没有活，不能算空转），
#: 过了窗口才响亮收工。
#: 为什么是 1800（与 `DEFAULT_WAIT_SEC` 同档）：**提前放弃省不下任何东西** —— kernel 默认
#: 不退出（`shutdown_kernel_on_exit=False`，cell 2 中途取回要它），放弃后配额照样烧到会话结束；
#: 而 hub 回来了就能把剩下的几小时用上。所以要人想早收工就把它调小 / 设 0（第一拍即收工）。
HUB_WAIT_SEC = 1800.0

#: 等包缺省时长（秒）：hub 没导出 / 用户还没上传，都在这条线上等。
DEFAULT_WAIT_SEC = 1800.0
#: **清单全为终态**时的收工窗口（秒）——`CFG.idle_wait_terminal_sec`。
#: 为什么和 `DEFAULT_WAIT_SEC` 分开：1800s 是「活还没到」的窗口（等新开课 / 等导出），
#: 而终态（`completed` = 本段跑满待人重导包 / `not_offline` = 人固定在离线之外）只有**人介入**
#: 才复活 ⇒ 再等下去纯烧会话时间（2026-10-07 现场：17:04 已全终态，却空转到 17:33 = 29 分钟）。
#: 300s 只给人一个「重导包」的介入窗口；0 = 立刻收工，1800 = 恢复旧行为。
IDLE_WAIT_TERMINAL_SEC = 300.0
#: 等包循环的轮询间隔（秒）——两条源都在这条间隔上轮。
DEFAULT_POLL_SEC = 15.0


def blocked_poll_sec(rows: list[dict], poll: float) -> float:
    """有活但被别人持有时，按最近租约到期缩短再问间隔（P2-1）。

    空队列仍用 15s（没有可观测的到活信号）；但「2s 后过期」的课不该也等满 15s。
    下限 1s（测试可把 `poll` 压到毫秒级），上限就是配置的 `queue_poll_sec`。
    """
    if not rows or poll <= 0:
        return max(0.0, poll)
    try:
        soonest = min(float(r.get("expires_in") or poll) for r in rows)
    except (TypeError, ValueError):
        return poll
    return min(poll, max(min(1.0, poll), soonest))
#: hub 取包的重试上限（轮数；`CFG["hub_tries"]`，0 = 不限）。到顶就转「等上传」模式。
DEFAULT_HUB_TRIES = 10
#: 探活与取包的超时（秒）。取包给得宽：任务包几 MB～几十 MB，云机的下行不一定快。
PING_TIMEOUT = 8.0
PACK_TIMEOUT = 300.0
#: `claim` 的客户端超时（秒）。**必须**大于 hub 在这条应答里可能花掉的时间：
#: 成功分支里 `hub/offline.py::_ask_console_freshness` 会**同步**请一次控制台核对包新鲜度
#: （预算 `hub/task_pack.py::TASK_PACK_TRIGGER_TIMEOUT_SEC` = 8s，控制台挂住时就是整 8s）
#: ⇒ 旧值 `PING_TIMEOUT`（8.0）与 hub 的预算**撞在同一个数上**，客户端恰好先到点。
#: 为什么这是 bug 而不只是「重试一次」：claim 是**写**——hub 可能已经把租约发出去、hold
#: 已落盘，客户端却只看到 `net`（按纪律照旧跑、**无租约**）⇒ 那份 hold 没人交还，一拖一
#: 把本盘其余课全挡在 `busy` 上等 900s（2026-10-20 实测：e2e 的三门课只跑成第一门）。
#: 20s 之外的余量留给同一分支里的包 sha256（几十~几百 MB 的包要真读一遍）。
CLAIM_TIMEOUT = 30.0
#: 手动上传的搜索位置（浅扫，不递归大树）：工作目录/挂载点/平台默认落点。
UPLOAD_GLOBS = (
    ".",
    "/content",
    "/kaggle/working",
    "/kaggle/input/*",
    "/content/drive/MyDrive",
)


def is_kaggle(env: dict | None = None, *, exists: Callable[[str], bool] = os.path.isdir) -> bool:
    """是否在 Kaggle 容器里（与 `remote/artifacts.py::is_kaggle` 同一判据）。

    本模块**不能** import `remote.*`（拿包之前它还不存在），所以判据在这里重写一份，
    由 `tests/remote/test_offline_boot.py` 盯着两边同值：官方标记 `KAGGLE_KERNEL_RUN_TYPE`、
    交付面 `offline_deliverable.download_dir()` 已在用的 `KAGGLE_URL_BASE`，或 `/kaggle/working` 存在。
    """
    e = os.environ if env is None else env
    if e.get("KAGGLE_KERNEL_RUN_TYPE") or e.get("KAGGLE_URL_BASE"):
        return True
    return bool(exists("/kaggle/working"))


def _load_tailscale_boot() -> Any:
    """随 code.zip 下发时是 `remote.tailscale_boot`；从 GitHub raw 拉到临时目录时是顶层模块。"""
    for _name in ("remote.tailscale_boot", "tailscale_boot"):
        try:
            return importlib.import_module(_name)
        except ImportError:
            continue
    raise ImportError("找不到 tailscale_boot（远端引导模块拉取失败？）")


class LandProviderModule(Protocol):
    blob_roots_of: Callable[[str | Path], list[Path]]
    provider: Callable[..., Callable[[Path, int], Mapping[str, Path]]]


class BootPorts(NamedTuple):
    """离线引导「与这台机器打交道」的九步（P0-8 端口对象，2026-11-28）。

    本模块是 **standalone 运输单元**（notebook 从 GitHub raw 拉单个文件），所以协作者都是
    本文件里的模块级函数。端口把这些实现收成字段，缺省装配在 `12_entry`，测试改一个字段
    只换自己关心的那一步：

        monkeypatch.setattr(ob, "BOOT", ob.BOOT._replace(run_bc_once=fake))

    ★ 为什么是 `NamedTuple` 而不是 `dataclass(frozen=True)`：本模块会被 `spec_from_file_location`
      **不注册 `sys.modules`** 地装载（`test_module_imports_without_remote_on_sys_path` 就是这么
      钉单文件运输契约的），而 dataclass 解析字符串注解时要回查 `sys.modules[cls.__module__]`
      ⇒ 实测 `AttributeError: 'NoneType' object has no attribute '__dict__'`。NamedTuple 惰性
      存注解，没有这个前提；`_replace` 就是「换一个字段」的同义面。

    ★ 调用点一律 `BOOT.x(...)`（调用时读模块全局）；绑成缺省参数会让 `patch … BOOT` 静默打空。
      前两个 loader 的返回类型只能是 `Any`：`importlib.import_module` 拿到的兄弟模块没有静态
      声明面（本模块既不能静态 import 它，也不应替它复制一份字段表）；供者模块只用
      `LandProviderModule` 声明本文件真正会读的两个能力。
    """

    #: `_load_deliverable`：交付面兄弟模块（可报错 —— 拉取名单缺它时响亮说）。
    load_deliverable: Callable[[], Any]
    #: `_load_tailscale_boot`：tailscale 引导模块（同样按兄弟文件 / 包内两种形态找）。
    load_tailscale_boot: Callable[[], Any]
    #: `_load_land_provider`：可选整份权重提供者（缺模块时由打包腿响亮回落）。
    load_land_provider: Callable[[], LandProviderModule]
    #: `_post_json`：控制面小 POST → `(状态码, dict)`（连不上 = `(0, {})`）。
    post_json: Callable[..., tuple[int, dict]]
    #: `_run_batch`：一批课程的串行执行腿。
    run_batch: Callable[[BatchRunSpec], int]
    #: `_explicit_leases`：点名腿先 claim 再取包（单个真源是 hold）。
    explicit_leases: Callable[[dict, dict, Callable[[str], None]], dict]
    #: `_bc_code_ready`：包内 worker 是否已可导入（BC 冷启动判据）。
    bc_code_ready: Callable[[], bool]
    #: `_run_bc_once`：领一份 BC 作业并跑完 → 处理了几份。
    run_bc_once: Callable[..., int]
    #: `_build_opener`：带 tailnet 代理判据的 urllib opener。
    build_opener: Callable[[], urllib.request.OpenerDirector]

    # ── 2026-12-03（P0-8 第八十二刀）：队列/取包/跑课的可注入步骤 ─────────────
    #: `hub_candidates`：按 `HUB_URL` + Secrets 候选排 hub 顺序。
    hub_candidates: Callable[..., list[str]] | None = None
    #: `fetch_task_list`：`GET /offline/tasks` → 清单；`None` = hub 不支持/不可达。
    fetch_task_list: Callable[..., list[dict] | None] | None = None
    #: `claim_course`：领一门课的租约 → `(token, reason)`。
    claim_course: Callable[..., tuple[str, str]] | None = None
    #: `run_one_course`：跑一局（`_run_batch` 的每门课）。
    run_one_course: Callable[..., int] | None = None
    #: `resolve_courses`：点名/队列两种问法 → picks / blocked / 原始行。
    resolve_courses: Callable[..., tuple[list[dict], list[dict], list[dict]]] | None = None
    #: `heartbeat_loop`：续租守护线程的 stop event。
    heartbeat_loop: Callable[..., threading.Event] | None = None
    #: `release_course`：交还租约。
    release_course: Callable[..., None] | None = None
    #: `probe_hub`：`/ping` 探活。
    probe_hub: Callable[..., bool] | None = None
    #: `obtain_pack`：取任务包（可能 `None` = 可选腿没拿到）。
    obtain_pack: Callable[..., Path | None] | None = None
    #: `ensure_code`：把包里的 `code.zip` 落成 `dest` 的权威码树。
    ensure_code: Callable[..., None] | None = None
    #: `ensure_ts_tree`：把包里的 `ts/` 落成 `dest` 的 TypeScript 树。
    ensure_ts_tree: Callable[..., None] | None = None
    #: `fetch_resume`：从 hub 拉锚点轮次铺进 `dest_dir`。
    fetch_resume: Callable[..., Path | None] | None = None
    #: `install_progress_pinger`：装进度打点钩子 → 收尾结算函数。
    install_progress_pinger: Callable[..., Callable[[], str]] | None = None
    #: `local_artifacts`：本机已有产物的清单（`None` = 没有）。
    local_artifacts: Callable[..., dict | None] | None = None
    #: `is_kaggle`：当前会话是否跑在 Kaggle（tailscale 与代理改写的判据）。
    is_kaggle: Callable[[], bool] | None = None
    #: 等用户上传时扫描的落点（缺省 `UPLOAD_GLOBS`）。
    upload_globs: tuple[str, ...] | None = None
    #: `fetch_task_pack`：从 hub 取整段任务包（`None` = 这一次没取到）。
    fetch_task_pack: Callable[..., Path | None] | None = None
    #: `prompt_upload`：Colab 上传框（`None` = 用户没传）。
    prompt_upload: Callable[..., Path | None] | None = None
    #: `rmtree`：删码树 / 清暂存（缺省 `shutil.rmtree`）。
    rmtree: Callable[..., None] | None = None
    #: `worker_id_of`：从工作目录算这台盘的 worker id。
    worker_id_of: Callable[..., str] | None = None
    #: 代码落点（缺省 `CODE_DIR`；`None` 之外的空串也按缺省走）。
    code_dir: str | None = None
    #: `run_bc_course`：一门 BC 课从领作业到收工。
    run_bc_course: Callable[..., int] | None = None
    #: `worker_loop`：包内 `remote.worker.worker_loop`（BC 单发腿复用同一循环）。
    worker_loop: Callable[..., int] | None = None


def _build_opener() -> urllib.request.OpenerDirector:
    """显式 ProxyHandler —— Colab 的 `urlopen()` 不读 HTTP_PROXY 环境变量（2026-09-16 实测）。

    与 `remote/notebook_boot.py::_build_opener` 同一份判断；离线盘多抄十行也值，
    因为少了它，userspace tailscale 一开，hub 就再也够不着了（而离线模式里
    「够不着」会静默退化成「等人上传」——最难查的一种）。
    """
    proxies: dict[str, str] = {}
    for k in ("http_proxy", "HTTP_PROXY"):
        v = os.environ.get(k)
        if v:
            proxies["http"] = v
            break
    for k in ("https_proxy", "HTTPS_PROXY"):
        v = os.environ.get(k)
        if v:
            proxies["https"] = v
            break
    if proxies:
        return urllib.request.build_opener(urllib.request.ProxyHandler(proxies))
    return urllib.request.build_opener()



# ═══ part 3/12: 03_pack — 任务包识别：索引 / 计划 / 落点扫描 / 上传框 / 本机产物对账 / hub 候选 ═══
# ── 任务包识别（只靠 zipfile，不 import remote）────────────────────────────


def read_pack_index(zip_path: str | Path) -> dict:
    """读任务包索引（`task.json`）；不是任务包就抛 `ValueError`（调用方决定响亮还是跳过）。

    刻意**不**复用 `remote.bundle.read_bundle_index`：本函数要在 `remote` 进 `sys.path`
    **之前**可用（先有包才有代码）。两边的判据（magic）有测试对账。
    """
    p = Path(zip_path)
    try:
        with zipfile.ZipFile(p) as zf:
            idx = json.loads(zf.read(BUNDLE_INDEX).decode("utf-8"))
    except KeyError as e:
        raise ValueError(f"不是任务包（缺 {BUNDLE_INDEX}）: {p}") from e
    except (OSError, ValueError, zipfile.BadZipFile) as e:
        raise ValueError(f"任务包不可读（{type(e).__name__}: {e}）: {p}") from e
    if not isinstance(idx, dict) or idx.get("magic") != BUNDLE_MAGIC:
        raise ValueError(f"任务包身份不符（magic != {BUNDLE_MAGIC}）: {p}")
    return idx


def read_pack_plan(zip_path: str | Path) -> dict:
    """读任务包里的 `plan.json`（读不到 / 不是 dict ⇒ `{}`，**永不抛**）。

    为什么需要它（2026-10-14，plan/offline-segment-restart §2-J1）：「包是不是本机进度的
    **加长段**」要用包自己的 `start_it`/`end_it`——而且必须是**与 `run_loop`/`ArtifactStore`
    将要用的同一份字节**。索引（`task.json`）里的 `it` 是「下一轮」= `start_it + 1`，
    拿它减一是**另一条**算术，等于多一处能错的地方（差一格就会把合法续段判成「不是续段」）。
    读不到 ⇒ 调用方按「不收包」处理（保守方向 = 本机优先，一个字都不变）。
    """
    try:
        with zipfile.ZipFile(Path(zip_path)) as zf:
            plan = json.loads(zf.read(PLAN_NAME).decode("utf-8"))
    except (KeyError, OSError, ValueError, zipfile.BadZipFile):
        return {}
    return plan if isinstance(plan, dict) else {}


def course_from_pack_name(path: str | Path) -> str:
    """从 `task-<课>.zip` 里取出 `<课>`（不符合习惯命名 → 空串，不猜）。

    控制台导出写的就是这个名字，`remote/bundle` 的索引里**没有** course 键（课程全文在
    `course.jsonc` 里，解析它得先进 `remote` 包）。所以「跑的是哪门课」这一步只靠文件名，
    而且**只用于对账** —— 取不到就不对账，绝不用猜值去拦人。与
    `remote/deliver_zip.py::course_from_filename` 同一条命名约定。
    """
    m = re.fullmatch(r"task-(.+)\.zip", Path(path).name, re.IGNORECASE)
    if not m:
        return ""
    name = m.group(1).strip()
    return name if re.fullmatch(r"[A-Za-z0-9._-]{1,64}", name) else ""


def is_task_pack(path: str | Path) -> bool:
    """是不是任务包（`read_pack_index` 的无异常外壳）——扫目录时用，绝不因一个坏 zip 炸整轮。"""
    try:
        read_pack_index(path)
    except (ValueError, OSError):
        return False
    return True


def find_uploaded_pack(cfg: dict, log: Callable[[str], None]) -> Path | None:
    """在 `task_zip` 指定处或若干落点里找**新的**任务包（按 mtime 取最新）。

    为什么按 mtime 取最新而不是按名字：同一门课会导出多次（改超参后重导），而用户的
    动作永远是「把刚下载的那个传上来」——最新的那个就是他要跑的那个。
    """
    explicit = str(cfg.get("task_zip") or "").strip()
    if explicit:
        p = Path(explicit).expanduser()
        if p.is_file():
            return p
        log(f"CFG.task_zip 指向的包不存在，改去落点里找：{p}")
    cands: list[Path] = []
    for pat in (BOOT.upload_globs or UPLOAD_GLOBS):
        base = Path(pat).expanduser()
        try:
            if base.is_file():
                cands.append(base)
            elif base.is_dir():
                cands.extend(q for q in base.glob("*.zip") if q.is_file())
        except OSError:
            continue
    cands = sorted({q.resolve() for q in cands}, key=lambda q: q.stat().st_mtime, reverse=True)
    for q in cands:
        if is_task_pack(q):
            return q
    return None


def prompt_upload(log: Callable[[str], None]) -> Path | None:
    """Colab：弹一次文件上传框（用户口径「等待用户手动上传」的最短路径）。

    只在 Colab 且 `prompt_upload` 开着时可用；任何失败都**不致命**——叫不动就退回轮询
    （Kaggle 没有上传框，只能靠 Add Data 挂数据集；那里轮询才是正路）。

    **调用点约束**（2026-10-04）：只许在 hub 重试到上界（`hub_parked`）或没配 hub 之后调
    ——`files.upload()` 会**阻塞**在交互上，抢在重试前面弹就等于关掉了自动取包这条路。
    """
    try:
        # 本机装了 `google.colab` 但仓库里没有它的 stubs：Mypy 只报 `import-untyped`。
        # （此前还列着 `import-not-found`——那一条在装了包的机器上是用不到的，删。）
        from google.colab import files  # type: ignore[import-untyped]

        log("弹出上传框：请选择控制台导出的 task-<课>.zip（在控制台「导出任务包」下载）")
        got = files.upload()
        for name in got or {}:
            if str(name).lower().endswith(".zip"):
                log(f"已收到上传文件: {name}")
    except Exception as e:  # 非 Colab / 无交互内核 / 用户取消
        log(f"上传框不可用（{type(e).__name__}: {e}）——改为轮询文件落点")
        return None
    return find_uploaded_pack({}, log)


# ── 本机产物优先（plan/offline-rerun-local-first §3/§4.1）─────────────────────


def _read_json_file(p: Path) -> dict | None:
    """读一个小 json（缺失/损坏/非对象 → None）：本机产物判据**绝不因半截文件炸**。"""
    try:
        loaded = json.loads(p.read_text(encoding="utf-8"))
    except (OSError, ValueError):
        return None
    return loaded if isinstance(loaded, dict) else None


def restore_from_backup(dest: str | Path, backup_root: str | Path, log: Callable[[str], None]) -> dict | None:
    """恢复腿：本地产物**三件不齐** ∧ 网络盘备份**三件齐** ⇒ 从备份反向恢复到本地根。

    ★ 2026-10-14（`plan/offline-local-disk-first` §3.5 / 评审 P1-3）：这是「产物落本地盘」的
    **配套必要条件** —— 没有它，「产物落本地 + cell 死」= 段进度静默归零（`local_first` 判据永远
    不成立 ⇒ 会去重新取包开段）。

    **优先级 = 本地根 > hub 锚点 > 网络 `backup/`**（§3.5 的表）：
      · 本地**已有**三件 ⇒ 一个字都不动（本地更新是常态，备份是恢复窗口）——这是「本地根」那一档；
      · 本地空、备份齐 ⇒ 恢复（**hub 锚点那一档不必在这里分先后**：恢复完 `--resume-dir`
        照旧递给 `run_loop`，它自己会「不新于产物当前进度就丢弃」——两条路都过「同轮齐全」判据）；
      · 两边都不齐 ⇒ `None`，交给今天的行为（取包起跑）。

    ⚠ 恢复过来的只有**产物面**（三件 + 轮次 + 全量包）：`code.zip` / TS 树不在备份里
    （计划 §3.4 的抽屉只装这些）⇒ 恢复后的会话仍要靠任务包或 hub `/code` 拿工具态
    （那是 `ensure_code` 的既有顺序，不是新的失败面）。
    """
    local = (BOOT.local_artifacts or local_artifacts)(dest)
    if local is not None:
        log(f"本地产物齐全（it{local['last_it']}）—— 不看网络盘备份（恢复只在本地空时发生）")
        return local
    deliverable = BOOT.load_deliverable()
    ready = deliverable.backup_ready(backup_root)
    if ready is None:
        log(f"本地产物空（{dest}），网络盘备份也不齐（{backup_root}）——按老规矩取包起跑")
        return None
    log(f"本地产物空，网络盘备份齐（it{ready['last_it']}）⇒ 反向恢复到本地根（{backup_root} → {dest}）")
    if not deliverable.install_backup(backup_root, Path(dest), log):
        log(f"WARN 从备份恢复到本地根失败（{backup_root} → {dest}）—— 按老规矩重来（不拿半截当产物）")
        return None
    after = (BOOT.local_artifacts or local_artifacts)(dest)
    if after is None:
        log(f"WARN 恢复后本地产物仍不齐（{dest}）—— 按老规矩重来")
        return None
    log(f"已从网络盘备份恢复 it{after['last_it']}（三件齐全、权重在位）: {dest}")
    return after


def read_local_course_name(dest: str | Path) -> str:
    """产物根的课程标记（`<dest>/.course-name`）；缺失 / 坏值 ⇒ `""`（= 不知道，不猜）。"""
    try:
        text = (Path(dest) / LOCAL_COURSE_NAME).read_text(encoding="utf-8")
    except OSError:
        return ""
    name = text.strip()
    return name if name and "\n" not in name and len(name) <= 64 else ""


def claim_local_course(dest: str | Path, course: str, log: Callable[[str], None]) -> None:
    """把产物根标记成**本课**的（best-effort：写不下只降级，绝不因此停跑）。

    只在这确实是产物根（三件齐）且**还没有标记**时写：已有标记属于别的课 ⇒ 一个字都不动
    —— 那是「别的课在这儿跑过」的证据，覆盖它等于把事故现场洗掉。
    """
    if not course or (BOOT.local_artifacts or local_artifacts)(dest) is None:
        return
    root = Path(dest)
    have = read_local_course_name(root)
    if have == course:
        return
    if have:
        log(f"WARN 产物根已有别的课的标记（{have}）—— 不覆盖：{root / LOCAL_COURSE_NAME}")
        return
    try:
        (root / LOCAL_COURSE_NAME).write_text(course + "\n", encoding="utf-8")
    except OSError as e:
        log(f"WARN 课程标记写不下（{type(e).__name__}: {e}）—— 下次仍按 course_fp 对账")


def local_artifacts(dest: str | Path) -> dict | None:
    """本机产物目录的「续跑真值」（三件齐全才认，否则 None）。

    三件 = `state.json`（续跑点）+ `plan.json`（本段契约）+ `manifest.json`（代码/血统）。
    **为什么三件都要**：`run_loop` 的 `load_planned_manifest` 就是这么判的（缺一即拒）——
    这里不猜，只回答一个问题：要不要让包来改写这一段的计划与清单。
    """
    root = Path(dest)
    st = _read_json_file(root / STATE_NAME)
    plan = _read_json_file(root / PLAN_NAME)
    man = _read_json_file(root / MANIFEST_NAME)
    last_it = (st or {}).get("last_it")
    if st is None or plan is None or man is None:
        return None
    if not isinstance(last_it, int) or isinstance(last_it, bool):
        return None
    return {
        "root": root,
        "last_it": last_it,
        "start_it": int(plan.get("start_it", 0) or 0),
        "end_it": int(plan.get("end_it", 0) or 0),
        "plan_sha256": str(st.get("plan_sha256", "") or ""),
        "run_id": str(st.get("run_id", "") or ""),
        "code_sha256": str(man.get("code_sha256", "") or ""),
        "ts_code_sha256": str(man.get("ts_code_sha256", "") or ""),
        # 课程身份的两条来源：本课自己写的标记（准），老产物根没有 ⇒ 只有 manifest 的指纹。
        "course_name": read_local_course_name(root),
        "course_fp": str(man.get("course_fp", "") or ""),
    }


def read_pack_manifest(zip_path: str | Path) -> dict:
    """读任务包里的 `manifest.json`（读不到 / 不是 dict ⇒ `{}`，**永不抛**）。

    包内的 `manifest.json` 与 `run_loop` 将要用的那份是**同一份字节**：它的 `course_fp`
    是「这个包属于哪门课」的权威判据（缺了才退回 `course.jsonc` 的字节哈希）。
    """
    try:
        with zipfile.ZipFile(Path(zip_path)) as zf:
            man = json.loads(zf.read(MANIFEST_NAME).decode("utf-8"))
    except (KeyError, OSError, ValueError, zipfile.BadZipFile):
        return {}
    return man if isinstance(man, dict) else {}


def pack_course_fp(zip_path: str | Path) -> str:
    """任务包的课程身份：manifest 的 `course_fp`，缺了退回 `course.jsonc` 的字节 sha256。"""
    fp = str(read_pack_manifest(zip_path).get("course_fp", "") or "")
    if fp:
        return fp
    try:
        with zipfile.ZipFile(Path(zip_path)) as zf:
            return hashlib.sha256(zf.read(COURSE_NAME)).hexdigest()
    except (KeyError, OSError, zipfile.BadZipFile):
        return ""


def local_belongs_to_course(
    local: dict, course: str, pack: str | Path | None
) -> tuple[bool | None, str]:
    """本机产物是不是**这门课**的 ⇒ `(True / False / None, 判据一句话)`。

    为什么必须有这一问（★ 2026-11-22 现场）：产物根是**机器级**的（`CFG.local_root` 单课不
    加课程层），而 `CFG.course` 留空时课由 hub 在每次重启后派。「本机优先」只看三件齐不齐
    ⇒ g10-press（跑到 it331 被停课）的 plan/manifest 被拿来续训 hub 派的 g9-def，
    `--hub-course g9-def` 只是把别人的轮次报到 g9-def 账上。**本机优先的前提是同一门课。**

    判据序（越靠前越准）：
      ① 产物根的 `.course-name` 标记（本课开段时自己写的）——不受课程文件编辑影响；
      ② 老产物根没有标记 ⇒ 本的 `manifest.course_fp` 对包内 `manifest.course_fp`：
         同 = 同一份课程文件；不同 = 不是同一门课**或**课程文件被改过（后者按 D14 血缘也是
         新实验，不该悄悄续在老账本上）；
      ③ 都判不出 ⇒ `None`（按老行为本机优先——**不用猜值去拦人**，只在有证据时才换根）。
    """
    marked = str(local.get("course_name") or "")
    if marked:
        return (marked == course, f"产物根标记 course={marked}")
    if pack is None:
        return (None, "没有课程标记，也没有包可比对")
    pack_fp = pack_course_fp(pack)
    local_fp = str(local.get("course_fp") or "")
    if not pack_fp or not local_fp:
        return (None, "包或本机产物没有 course_fp")
    return (
        pack_fp == local_fp,
        f"course_fp 本机 {_sha12(local_fp)} vs 包 {_sha12(pack_fp)}",
    )


def pack_extends_local(local: dict, plan: dict) -> bool:
    """包是不是**本机进度的加长段**（纯函数；plan/offline-segment-restart §2-J1）。

    两条都成立才算：

      · `plan.start_it == local.last_it` —— **同一起点**。收包不会把本机已有的轮次往回拖
        （`start_it < last_it` = 回退重跑），也不会把本机没跑的那几轮抹掉
        （`start_it > last_it` = 直接从云机消失）。
      · `plan.end_it > local.end_it` —— **终点加长**。等长或更短 ⇒ 没有「新段」可言。

    ★ 这是对 `DECISIONS §2026-09-24-goalnn-offline-local-first`（本机优先）的**局部推翻**：
    那条要防的是「让包**重跑**本机已跑的轮次」，而这两条真的时候收包只会**往后接**——
    `ArtifactStore.start` 换段 ⇒ 新 state 的 `last_it = plan.start_it` ⇒ `plan_run` 的
    `todo = [it for it in planned_range() if it > last_it]` 正好是 `last_it+1 … 新 end_it`，
    一条旧轮都不重跑。判据**只在这两条上松口**，其余一切情形仍然本机优先。
    """
    try:
        local_last = int(local["last_it"])
        local_end = int(local["end_it"])
        pack_start = int(plan["start_it"])
        pack_end = int(plan["end_it"])
    except (KeyError, TypeError, ValueError):
        return False
    return pack_start == local_last and pack_end > local_end


def _sha12(text: object) -> str:
    s = str(text or "")
    return s[:12] if s else "-"


def describe_local_vs_pack(local: dict, idx: dict, *, adopt: bool = False) -> str:
    """G2 的对照行（本机 vs 包）：同段/异段一眼可辨 —— **绝不许静默换段**。

    ★ 2026-10-14（plan/offline-segment-restart §2-J1）：`adopt=True` = 包是本机进度的**加长段**，
    这一行必须把「收包」和它的边界（一条旧轮都不重跑）说出来 —— 静默换段与静默**不收**包一样难查。
    """
    same_plan = bool(local.get("plan_sha256")) and local["plan_sha256"] == str(
        idx.get("plan_sha256", "") or ""
    )
    head = "包与本机计划一致（同一段）" if same_plan else "★ 包与本机不是同一段"
    tail = (
        "——**收包**：包是本机进度的加长段（起点 it{last} 不变，终点 it{end} → it{pack_end}），"
        "本机已有的轮次一条不重跑".format(
            last=local["last_it"], end=local["end_it"], pack_end=idx.get("end_it")
        )
        if adopt
        else "——本机优先：**不**用包改写计划/清单（要换段请清空产物目录，或置 CFG.force_pack=true）"
    )
    return (
        f"{head}：本机 it{local['last_it']}"
        f"（计划 it{local['start_it']}→it{local['end_it']}，plan_sha12={_sha12(local['plan_sha256'])}）"
        f" vs 包 it{idx.get('it')}→it{idx.get('end_it')}"
        f"（commit {_sha12(idx.get('commit'))}，plan_sha12={_sha12(idx.get('plan_sha256'))}）"
        f"{tail}"
    )


def _local_sha(root: Path, fname: str, key: str) -> str:
    """从产物目录的一个 json 件里取一个 sha 字段（读不到/空 ⇒ `""` = 不设门）。"""
    return str((_read_json_file(root / fname) or {}).get(key, "") or "")


# ── hub 侧：解析地址 → 探活 → 取包 ─────────────────────────────────────────


def _hub_url(raw: object) -> str:
    """`HUB_URL` / `CFG.hub_url` 的合法形态 → 可用的 http(s) 地址（否则空串）。

    为什么要过滤：这两个值一个是手填的、一个来自 Secrets——脏值（空、`<...>` 占位符、
    误把 token 填进来）会被直接拼成 `<值>/offline/tasks`，`urllib` 只会报
    `unknown url type`（2026-11-20 用例暴露）。裸主机名补 `https://`（手填常态）。
    """
    u = str(raw or "").strip().rstrip("/")
    if not u or "<" in u:
        return ""
    if not u.startswith(("http://", "https://")):
        if "." not in u:
            return ""
        u = "https://" + u
    return u


def hub_candidates(cfg: dict, creds: dict) -> list[str]:
    """hub 候选地址（去重、保序）：`HUB_URL`（Secrets）→ `CFG.hub_url` → `HUB_IP`（tailnet）。

    ★ 2026-11-20（Kaggle 排队 30h 白白烧掉两次的根因）：`CFG.hub_url` 是**存 notebook 时**
    的字面量，而 cloudflared quick tunnel 换域名是常态（DECISIONS 禁令 #1）⇒ 排队越久，
    存着的 URL 越可能是死的（`[Errno -2] Name or service not known`）。Secrets 里的
    `HUB_URL` 可以在**不重存 notebook** 的前提下换掉，所以它排第一；两个都死也没关系，
    清单获取会逐个试，全不行就按 `hub_wait_sec` 的窗口等/收工。

    离线盘两条路都可能通：本机 hub 用 cloudflared 暴露成公网 URL 时**不需要 tailscale**；
    只有走 tailnet IP 时才需要（那条路才去起 tailscale）。

    **Kaggle 上不给 tailnet 候选**（用户口径 2026-09-23）：起了隧道也不通，把它放在候选里
    只会每次探活都白等一个超时；tailnet 地址与「起 tailscale」是同一条路的两半，一起跳过
    （只留 `hub_url` 那条公网路）。
    """
    out: list[str] = []
    for raw in (creds.get("HUB_URL"), cfg.get("hub_url")):
        u = _hub_url(raw)
        if u and u not in out:
            out.append(u)
    ip = "" if (BOOT.is_kaggle or is_kaggle)() else str(creds.get("HUB_IP") or "").strip()
    if ip:
        try:
            resolved = BOOT.load_tailscale_boot().resolve_hub_url("", ip, int(cfg.get("hub_port") or 0))
        except (ImportError, ValueError, TypeError):
            # 两类**真**失败：① 兄弟文件没拉下来（`ImportError`，引导形态常态）；② 配置里的
            # `hub_port` 是脏值（`ValueError` / `TypeError`）。`resolve_hub_url` 本身是纯字符串函数
            # （没有地址就返空串，不抛），所以它真抛就是我们的 bug —— 那档现在穿出去。
            resolved = ""
        if resolved and resolved not in out:
            out.append(resolved)
    return out


def probe_hub(hub: str, token: str, log: Callable[[str], None], timeout: float = PING_TIMEOUT) -> bool:
    """`GET /ping` 探活：True/False（**只判连通性**，鉴权错也算「通」——那是配置问题不是网络问题）。"""
    try:
        req = urllib.request.Request(
            hub.rstrip("/") + "/ping", headers=_headers(token)
        )
        with BOOT.build_opener().open(req, timeout=timeout) as resp:
            resp.read(1)
        return True
    except urllib.error.HTTPError as e:
        log(f"{hub} 应答 HTTP {e.code}（hub 在线，但鉴权/路由不对）")
        return e.code == 401 or e.code == 403
    except Exception as e:
        log(f"{hub} 连不上（{type(e).__name__}: {e}）")
        return False



# ═══ part 4/12: 04_fetch — 取包：重试预算 / HTTP 错误分类 / fetch_task_pack / fetch_resume / obtain_pack / 隧道 ═══
def _fetch_guarded(
    url: str, headers: dict[str, str], log: Callable[[str], None], label: str, total_timeout: float
) -> bytes:
    """取一个**大 body**：走引导期传输护栏（进度行 / 停滞 / 超预算 / 低速重抽）。

    护栏住 `tailscale_boot`（三个 notebook 都拉它）——它必须在 `code.zip` **之前**可用，
    而任务包正是被下载的那个东西（鸡生蛋）。万一它没加载（纯离线兑底路径），退回
    朴素整读并**响亮记一笔**：任务包几 MB～几十 MB，没护栏时一次坏签就是「一行日志
    都没多，干等」——绝不静默降级。
    """
    try:
        ts = BOOT.load_tailscale_boot()
    except ImportError as e:
        log(f"引导传输护栏不可用（{e}）——本次取包只有整超时，无停滞/低速判据")
        req = urllib.request.Request(url, headers=headers)
        with BOOT.build_opener().open(req, timeout=total_timeout) as resp:
            return resp.read()  # type: ignore[no-any-return]
    got: bytes = ts.fetch_guarded(
        ts.FetchSpec(
            url=url,
            headers=headers,
            log=log,
            label=label,
            total_timeout=total_timeout,
            attempts=3,
        )
    )
    return got


class PackUnavailableError(SystemExit):
    """「这门课没拿到任务包」——**只表示取包失败**，不等于训练失败。

    单开一类（`SystemExit` 的子类，message 逐字不变）是为了让 `run()` 能**只**放行这一类：
    多课程串行时跳过它继续下一门（plan/offline-switch-auto-bundle §3.5），而课程名不一致、
    产物目录不完整这类**配置错误**照旧立即停（继续跑没有意义）。

    为什么必须是 `SystemExit` 子类：既有用例与 notebook 都按 `SystemExit` 处理取包失败
    （`pytest.raises(SystemExit)` / cell 末尾 `raise SystemExit(_rc)`）——子类让它们逐字不变。
    """


def _http_error_parts(
    e: urllib.error.HTTPError, limit: int = 400
) -> tuple[str, dict]:
    """HTTPError 的响应正文 → `(人读正文, 解析出的 dict)`。**只读一次**。

    为什么要合成一个函数（评审 F2）：HTTPError 的 fp **读完即空** ⇒ 「先 `_http_error_body(e)`
    再读一次拿 `path`/`known_courses`」第二次只会拿到 `b""`（现场表现是「hub 说：（空正文）」）。
    这里一次 `e.read()`，正文文本与结构体都从同一份 bytes 出。
    """
    try:
        raw = e.read()
    except _BOOT_NET_ERRORS:  # 正文读不出来不该盖掉 HTTP 状态本身
        return "（无正文）", {}
    try:
        loaded = json.loads(raw.decode("utf-8", "replace"))
    except ValueError:
        loaded = None
    doc = loaded if isinstance(loaded, dict) else {}
    if doc.get("error"):
        return str(doc["error"])[:limit], doc
    text = raw.decode("utf-8", "replace").strip()
    return (text[:limit] or "（空正文）"), doc


def _http_error_body(e: urllib.error.HTTPError, limit: int = 400) -> str:
    """HTTPError 的响应正文（优先取 json 的 `error` 字段；读不到就说清「无正文」）。

    ⚠ 只能读一次：既要不只正文、又要正文里的字段时用 `_http_error_parts`（F2）。
    """
    return _http_error_parts(e, limit)[0]


def fetch_task_pack(
    hub: str,
    token: str,
    course: str,
    dest_dir: Path,
    log: Callable[[str], None],
    timeout: float = PACK_TIMEOUT,
    *,
    lease: str = "",
) -> Path | None:
    """`GET /offline/task-pack?course=<课>[&lease=<token>]` → 落到 `dest_dir/task-<课>.zip`。

    返回 None = **这一次**没取到（404 还没导出 / 网络抖动）——调用方据此重试或转手动。
    401/403 也不抛：包可能已经在用户手上，手动路仍然能把任务做完，所以只响亮记一笔。

    ★M1b / P1-2：hub 的取包门现在还会问「这门课有没有 **live hold**」——有主时（包括
    **本机自己**刚 claim 完）不带 `?lease=` 会吃 409。所以 `_run_batch` 领到租约后必须把
    token 一路传到这里（空 = 老路径：没领租约的 `CFG.course` 腿，只有「无人持」时才取得到）。
    """
    url = f"{hub.rstrip('/')}/offline/task-pack?course={urllib.parse.quote(course)}"
    if lease:
        url += f"&lease={urllib.parse.quote(lease)}"
    try:
        raw = _fetch_guarded(
            url, _headers(token), log, "task-pack", timeout
        )
    except urllib.error.HTTPError as e:
        if e.code in (401, 403):
            log(f"取包被拒 HTTP {e.code} —— HUB_TOKEN 不一致（手动上传仍然可行）")
        elif e.code == 404:
            # ★ 2026-09-25（plan/offline-switch-auto-bundle §3.2）：hub 的 404 正文里带
            #   诊断字段（`path` / `known_courses` / 触发回执），而此前只打一行固定文案 ⇒
            #   现场无法区分「包没导出」「hub 的 traj-root 不对」「hub 压根没发现这门课」
            #   （三条的表现逐字相同，用户 2026-09-25 因此白等 28 分钟）。这里把正文读出来。
            body, doc = _http_error_parts(e)
            log(f"hub 上还没有 task-{course}.zip —— 先在控制台「导出任务包」")
            if body and body not in ("（空正文）", "（无正文）"):
                log(f"  hub 说：{body}")
            path_s = str(doc.get("path") or "")
            known = doc.get("known_courses")
            if path_s:
                log(f"  hub 找的落点：{path_s}")
            if isinstance(known, list):
                names = ", ".join(str(x) for x in known)
                if course in [str(x) for x in known]:
                    log(f"  hub 已知课程：{names or '（无）'}（含本门 ⇒ hub 找得到课，只是没这个包）")
                else:
                    log(
                        f"  hub 已知课程：{names or '（一门都没有）'}（**没有本门** ⇒ hub 还没发现"
                        "这门课：课程名不一致 / 训练目录不新鲜 / hub 的 --traj-root 不是本机 tmp）"
                    )
            if doc:
                if doc.get("give_up"):
                    log("  hub 动作：重导已到上界 —— 请到控制台手动「导出任务包」")
                elif doc.get("triggered"):
                    log(f"  hub 动作：{doc.get('trigger_note') or '已替我们触发了一次重导'}，稍后会重试")
                elif doc.get("trigger_note"):
                    log(f"  hub 动作：{doc['trigger_note']}")
        elif e.code == 409:
            # 409 = hub 判「包已过期」（可能已经替我们触发重导）——**正文就是下一步**：
            # 只打一个数字的话，人在云机上看到的是「取包失败」，而真实原因已经写在正文里了
            # （plan/offline-rerun-local-first §8.3 第 3 条）。
            log(f"hub 说任务包已过期（HTTP 409）：{_http_error_body(e)}")
        else:
            log(f"取包失败 HTTP {e.code}：{_http_error_body(e)}")
        return None
    except Exception as e:
        log(f"取包异常（{type(e).__name__}: {e}）—— 稍后重试")
        return None
    dest_dir.mkdir(parents=True, exist_ok=True)
    dest = dest_dir / f"task-{course}.zip"
    dest.write_bytes(raw)
    sha12 = hashlib.sha256(raw).hexdigest()[:12]
    log(f"任务包就位: {dest}（{len(raw)} bytes, sha12={sha12}）")
    return dest


def fetch_resume(
    hub: str,
    token: str,
    course: str,
    dest_dir: Path,
    log: Callable[[str], None],
    timeout: float = PING_TIMEOUT,
) -> Path | None:
    """`GET /offline/resume?course=<课>` → 把锚点轮次铺进 `dest_dir`（秒级小请求，失败= None）。

    云机重领任务时「任务包比 hub 上的进度旧」是常态（包是导出那一刻的快照，而云机可能
    已被回收又重开）。锚点三件（weights/opt/指标行）拿到手后交给 `run_loop --resume-dir`，
    它把那一轮采纳进产物目录、从之后接着跑（用户口径：必须**同轮齐全**，否则退到更早轮
    ——所以这里只认 hub 给的那一轮，不在客户端自己扫描/凑件）。

    **拿到的就是整份**（2026-10-15 用户口径）：delta 只活在「回传进程 + hub 落地器」之间
    ——hub 受理回传时就地把压缩版重建为整份（`hub/deltas.py`），锚点也只交整份轮次；
    所以这里只是按 hub 报的实际文件名把三件取回来（`files`；老 hub 没这个键 ⇒ 两个候选名
    各试一次），客户端不做任何重建/凑链。

    任何失败都**不影响训练**（安静回 None，日志里留一行原因）：锚点只是「少跑几轮」的
    优化，包自带的起点永远能跑。
    """
    url = f"{hub.rstrip('/')}{OFFLINE_RESUME_PATH}?course={urllib.parse.quote(course)}"
    try:
        req = urllib.request.Request(url, headers=_headers(token))
        with BOOT.build_opener().open(req, timeout=timeout) as resp:
            meta = json.loads(resp.read().decode("utf-8"))
    except Exception as e:
        log(f"取续跑锚点失败（{type(e).__name__}: {e}）——从任务包自带起点跑")
        return None
    resume = meta.get("resume") if isinstance(meta, dict) else None
    if not isinstance(resume, dict):
        log("hub 上没有比任务包更新的完整轮次——从任务包自带起点跑")
        return None
    try:
        it = int(resume["it"])
    except (KeyError, TypeError, ValueError):
        log(f"续跑锚点元信息缺 it（{resume}）——忽略")
        return None
    ac_dir = dest_dir / f"it-{it:03d}"
    ac_dir.mkdir(parents=True, exist_ok=True)
    # ★ 字节走 `.../resume/blob`，**不是**上面那条元信息 URL（2026-10-14 事故，见常量处注释）：
    # hub 的 GET 分派按**路径等值**，`?it=&name=` 加在元信息路径上会被整个忽略 ⇒ 拿回来的是
    # 那段元信息 JSON，`run_loop` 的指纹闸当场判「传输损坏」⇒ 锚点永远用不上。
    blob_url = (
        f"{hub.rstrip('/')}{OFFLINE_RESUME_BLOB_PATH}?course={urllib.parse.quote(course)}"
    )
    # 件名：hub 在 meta 里报**实际文件名**（`files`，名字跟着内容走）；老 hub 没有这个键 ⇒
    # 两个候选名各试一次（整份名优先，与 `remote.delta_files.variants` 同序）。
    adv = resume.get("files") if isinstance(resume.get("files"), dict) else {}
    got: dict[str, str] = {}
    for part, cands in _RESUME_PART_NAMES.items():
        want = str(adv.get(part) or "")  # type: ignore[union-attr]
        names = (want, *(n for n in cands if n != want)) if want else cands
        for name in names:
            q = f"{blob_url}&it={it}&name={urllib.parse.quote(name)}"
            try:
                req = urllib.request.Request(q, headers=_headers(token))
                with BOOT.build_opener().open(req, timeout=timeout) as resp:
                    data = resp.read()
            except Exception as e:
                log(f"取续跑锚点件 {name} 失败（{type(e).__name__}: {e}）")
                continue
            (ac_dir / name).write_bytes(data)
            got[part] = name
            break
        else:
            # 三件不齐 = 这个锚点不可用（不是「少一件也能跑」）：退回包自带起点。
            log(f"取续跑锚点件 {part}（{'/'.join(names)}）一个都没取到——放弃该锚点")
            return None
    (dest_dir / "resume.json").write_text(
        json.dumps({**resume, "fetched_at": time.strftime("%Y-%m-%d %H:%M:%S")},
                   ensure_ascii=False, indent=1),
        encoding="utf-8",
    )
    log(
        f"续跑锚点就位：it{it}（来源 {resume.get('source')}，run={resume.get('run_id')}，"
        f"{got.get('weights')}/{got.get('opt')}，wfp={str(resume.get('weights_fp'))[:12]}…）"
        "——本段从它之后继续"
    )
    return dest_dir


#: 锚点三件的**件名 → 候选文件名**（`remote.delta_files.variants` 的口径在此留一份：本模块
#: 顶层不得 import `remote.*`）。`row.json` 只有一种名字（它是账本行，不是权重/动量）。
_RESUME_PART_NAMES: dict[str, tuple[str, ...]] = {
    "weights": ("weights.json", "weights.delta"),
    "opt": ("opt.tar", "opt.delta"),
    "row": ("row.json",),
}


# ── 拿包：hub 与手动两条源，一个等待循环 ───────────────────────────────────


def _try_hubs(
    hubs: list[str],
    broken: list[str],
    creds: dict,
    course: str,
    work_dir: Path,
    log: Callable[[str], None],
    *,
    lease: str = "",
) -> Path | None:
    """对着候选逐个试一轮取包（探活 → 取包），返回包或 None（纯函数壳，只求可测）。

    `broken` 就地记下**探活失败**的候选：够不着 ≠ 取不到 —— 够不着的候选在本次等待里不再探
    （探活超时 8s，无谓地重复探一个死地址就是白等），而「在线但没包」不算黑名单事件，
    它由调用方的重试上限兜住。**一轮只真取一次**（第一个够得着的候选说了算）——
    同一个包对 N 个候选各取一遍只是让日志变长。
    """
    tok = str(creds.get("HUB_TOKEN") or "")
    for hub in hubs:
        if hub in broken:
            continue
        if not (BOOT.probe_hub or probe_hub)(hub, tok, log):
            broken.append(hub)
            continue
        log(f"hub 在线: {hub}")
        if not course:
            log("没填 CFG.course —— 没法按课程取包（去控制台看课程名，或在 CFG 里填）")
            return None
        return (BOOT.fetch_task_pack or fetch_task_pack)(
            hub, tok, course, work_dir, log, lease=lease
        )
    return None


def obtain_pack(
    cfg: dict,
    creds: dict,
    log: Callable[[str], None],
    work_dir: Path,
    stop: Any = None,
    *,
    optional: bool = False,
    lease: str = "",
) -> Path | None:
    """拿任务包：显式路径 → 已有落点 → （hub 取 / 等人传）等到 deadline 为止。

    `optional=True`（本机已有产物时的「本机优先」路径）：**只试一次就收手**——包这时只是
    「代码/TS 的备源」，为一个可选的东西等 30 分钟（甚至因为等不到而拒绝起跑）正是用户
    抱怨的那种白等。所以：`wait_s` 归零、不弹上传框、取不到**返回 `None`**（不是
    `SystemExit`——`0s` 的既有语义是「不等待，立刻报错」，与本模式无关）。

    **两条源在同一个循环里轮询**（每轮先看落点、再试 hub）：用户随时可能上传，hub 也随时
    可能被点上「导出」——把它们排成先后两步，会让「上传之后又等满 hub 的超时」这种事发生。
    **上传框只在 hub 试满上限之后弹一次**（2026-10-04：`files.upload()` 阻塞在交互上，
    抢在重试前面弹 = 重试机制失效）；没配 hub 时立刻弹（那已是唯一的路）。

    **hub 只试 `CFG["hub_tries"]` 轮**（缺省 `DEFAULT_HUB_TRIES` = 10，0 = 不限）：连试这么多
    轮还没拿到就不再碰 hub，**转入「等上传」模式**并响亮说明（用户口径 2026-09-23）。原来
    没有上限，hub 没导出时就把 30 分钟全花在每 15s 一次的探活/取包上：云机侧看起来像死了，
    而实际上它只是在一个永远不会成功的请求上刷日志。到点仍无包 ⇒ `SystemExit`，正文就是
    下一步该做什么（不猜、不静默重试）。
    """
    explicit = str(cfg.get("task_zip") or "").strip()
    if explicit and Path(explicit).expanduser().is_file():
        p = Path(explicit).expanduser()
        log(f"用 CFG.task_zip 指定的任务包: {p}")
        return p

    found = find_uploaded_pack(cfg, log)
    if found is not None:
        log(f"落点里已有任务包: {found}")
        return found

    course = str(cfg.get("course") or "").strip()
    # 注意 `0` 是**合法**值（「不等待，立刻报错」）——不能用 `or` 兜底（falsy-zero 陷阱）。
    wait_s = DEFAULT_WAIT_SEC if cfg.get("wait_pack_sec") is None else float(cfg["wait_pack_sec"])
    if optional:
        wait_s = 0.0  # 本机优先：只试一次（下面的 prompt 门也是 `wait_s > 0`）
    poll_s = max(0.05, float(cfg.get("poll_sec") or DEFAULT_POLL_SEC))
    # 同样注意 `0` 是**合法**值（不限轮数）——不能用 `or` 兜底（falsy-zero 陷阱，实测踩过）。
    tries_raw = cfg.get("hub_tries")
    max_hub_tries = DEFAULT_HUB_TRIES if tries_raw is None else max(0, int(tries_raw))
    deadline = time.time() + max(0.0, wait_s)
    hubs = (BOOT.hub_candidates or hub_candidates)(cfg, creds)
    hubs_tried_ts = False
    prompted = False
    hub_broken: list[str] = []
    hub_tries = 0
    hub_parked = False
    if optional:
        log(
            f"本机已有产物 ⇒ 只试一次 hub 取包（不等、不弹上传框）："
            f"hub 候选 {hubs or '(没配 hub 地址)'}"
        )
    else:
        log(
            f"等任务包（上限 {wait_s:.0f}s）：hub 候选 {hubs or '(没配 hub 地址)'}"
            + (f"，hub 最多试 {max_hub_tries} 轮" if max_hub_tries else "，hub 不限轮数")
        )
    while True:
        found = find_uploaded_pack(cfg, log)
        if found is not None:
            log(f"收到任务包: {found}")
            return found
        if stop is not None and stop.is_set():
            raise SystemExit("[offline] 收到停机信号 —— 等包中止（未开始任何训练）")
        if not hub_parked and hubs:
            hub_tries += 1
            got = _try_hubs(hubs, hub_broken, creds, course, work_dir, log, lease=lease)
            if got is not None:
                return got
            if not hubs_tried_ts and all(h in hub_broken for h in hubs):
                # 所有候选都够不着：**这时**才值得去起 tailscale（可能只是还没入 tailnet）。
                ip = ensure_tailscale(cfg, creds, log)
                hubs_tried_ts = True
                if ip:
                    # 之前的失败是「还没入 tailnet」，不是「地址不对」——清掉黑名单重试全部候选。
                    hub_broken.clear()
                    hubs = (BOOT.hub_candidates or hub_candidates)(cfg, creds)
                    continue
            if max_hub_tries and hub_tries >= max_hub_tries:
                hub_parked = True
                log(
                    f"hub 取包试了 {hub_tries} 轮都没成功（CFG.hub_tries={max_hub_tries}）"
                    "⇒ 转入「等上传」模式，不再轮询 hub：去控制台「导出任务包」→ 上传到本 "
                    "notebook（Colab 上传框 / Kaggle Add Data），或写进 CFG['task_zip']；"
                    "若你刚导出、想让它自己取，**重跑本 cell** 即可"
                )
        # ★ 2026-10-04 Colab 现场：弹框（`files.upload()`）会**阻塞**在交互上——抢在 hub
        #   重试前面弹，等于把「hub 正在导包、稍后自动取到」这条路一刀切断（现场日志：
        #   hub 刚说「已替你触发一次重导，稍后重试」，下一行就是上传框 ⇒ 重试机制失效）。
        #   用户口径：先让 hub 试满 `hub_tries` 轮（转「等上传」模式）**才**弹。没配 hub
        #   时无重试可破坏，照旧立刻弹（那是唯一的路）。
        if (
            not prompted
            and (hub_parked or not hubs)
            and cfg.get("prompt_upload", True)
            and wait_s > 0
        ):
            prompted = True
            got = (BOOT.prompt_upload or prompt_upload)(log)
            if got is not None:
                return got
        if time.time() >= deadline:
            break
        time.sleep(max(0.05, min(poll_s, deadline - time.time())))

    if optional:
        log("本机优先：这次没取到包 —— 代码/TS 从产物目录取，回传 best-effort（不因此停跑）")
        return None
    raise PackUnavailableError(
        f"[offline] {wait_s:.0f}s 内没拿到任务包 —— 两条路任选其一：\n"
        f"  ① hub 取包：控制台「导出任务包」（导出要求该课训练已停）→ 保持 hub 在线"
        f"（{'、'.join(hubs) if hubs else 'CFG.hub_url / HUB_IP 未配'}）→ 重跑本 cell；"
        f"\n  ② 手动送包：控制台下载 `task-<课>.zip` → 上传到本 notebook（Colab 上传框 / "
        f"Kaggle Add Data）或写进 `CFG['task_zip']` → 重跑本 cell。"
    )


def ensure_tailscale(cfg: dict, creds: dict, log: Callable[[str], None]) -> str:
    """best-effort 起 tailscale（离线模式**不因它失败而终止**：没隧道还有手动路）。

    ★ 凭据必须在进本函数之前读完：`ensure` 会把进程代理改写成只转发 Tailscale IP 的
    userspace 代理，之后平台 Secrets（公网 HTTPS）就够不着了（2026-09-17 Kaggle 事故）。

    ★ **Kaggle 上一律跳过**（用户口径 2026-09-23）：那里既没有 NET_ADMIN 也换不得网络
    命名空间，**正是**上面那个事故的现场；换不来隧道，只换来一个改坏了的代理环境。
    所以这一层（而不是调用点）做短路：任何将来新增的调用点都不会绕过它。
    """
    if (BOOT.is_kaggle or is_kaggle)():
        log("Kaggle 环境 ⇒ 跳过 tailscale（起不来隧道，且 userspace 引导会改坏平台代理）")
        return ""
    key = str(creds.get("TS_AUTHKEY") or "").strip()
    if not key:
        log("没有 TS_AUTHKEY —— 跳过 tailscale（只走公网 hub_url / 手动送包）")
        return ""
    try:
        ts = BOOT.load_tailscale_boot().ensure(
            {
                "ts_authkey": key,
                "ts_ephemeral": bool(cfg.get("ts_ephemeral", True)),
                "proxy_env": True,
                "engine": str(cfg.get("ts_engine") or ""),
            },
            log,
        )
        return str(ts.get("ip") or "")
    except Exception as e:
        log(f"tailscale 起不来（{type(e).__name__}: {e}）—— 继续走手动送包")
        return ""



# ═══ part 5/12: 05_code — 代码引导：code.zip 装配 + 导入哨兵 / TS 运行时树 / token 与租约文件 ═══
# ── 跑：code.zip 引导 → run_loop（与云端 worker 同一条链）──────────────────


def _pack_member(pack: Path | None, name: str) -> bytes | None:
    """读包里的一个成员（没包/不是 zip/没这个件 → None，不抛）——本机优先时包只是备源。"""
    if pack is None:
        return None
    try:
        with zipfile.ZipFile(pack) as zf:
            return zf.read(name)
    except (KeyError, OSError, zipfile.BadZipFile):
        return None


# ── 代码 / TS 就位（工具态取权威源 + 导入哨兵 + 换码事务；plan/offline-code-authority-and-width）──
#
# 三件事住在这里，顺序就是判据：
#   ① 候选序 = **任务包 → hub `/code` → 本机产物**（惰性：hub 只在包缺件时才取）；
#   ② 每个候选解出来先过**导入哨兵**（混血树在训练之前就被拦下，不等 train_core）；
#   ③ 选定即**换码事务**：字节写回产物目录 + 原子改写段级 manifest 的那把 sha。

#: Windows 下 spawn 子进程的旗标（`CREATE_NO_WINDOW`）——本模块不许依赖 `common`，就地一份。
#: 非 Windows = 空 dict（POSIX 上给非零 `creationflags` 会抛 ValueError）。
_NT_NO_WINDOW: dict[str, Any] = (
    {"creationflags": 0x08000000} if os.name == "nt" else {}
)

#: 导入哨兵的清单 / 超时 / 本仓顶层包（与 `common/code_sentinel.py` 逐字相同，用例对账）。
#: 为什么这里**内联一份**同形实现（而不是延迟 import 仓库里那份）：本模块是自包含引导模块，
#: 而哨兵要判的正是**候选树自己** —— 判据不能交给被审对象（老包还没有 `common/code_sentinel.py`；
#: 且 `common/proc.py` 的「谁不能用本包」明写本模块不许依赖 `common`）。
_SENTINEL_MODULES: tuple[str, ...] = ("common.shard", "worker.ppo.np_core", "remote.run_loop")
_SENTINEL_TIMEOUT_SEC = 60.0
_SENTINEL_REPO_TOPS: tuple[str, ...] = ("biz", "common", "remote", "worker")
#: 子进程正文：逐个 import，失败时把**分类**打成一行 JSON（父进程只解析它，不从 stderr 猜）。
#: `kind="env"`（缺第三方：numpy/torch…）与 `kind="code"`（本仓模块坏了）必须分开 —— 前者放行
#: （换候选也换不来一个 numpy），后者换候选 / 拒跑。
_SENTINEL_SCRIPT = (
    "import importlib, json, os, sys, traceback\n"
    "mods = [m for m in os.environ.get('BCITY_SENTINEL_MODULES', '').split(',') if m]\n"
    "tops = {t for t in os.environ.get('BCITY_SENTINEL_REPO_TOPS', '').split(',') if t}\n"
    "for m in mods:\n"
    "    try:\n"
    "        importlib.import_module(m)\n"
    "    except BaseException as e:\n"
    "        tb = traceback.format_exc().strip().splitlines()[-4:]\n"
    "        is_mnf = isinstance(e, ModuleNotFoundError)\n"
    "        miss = str(getattr(e, 'name', '') or '').split('.')[0] if is_mnf else ''\n"
    "        kind = 'env' if (miss and miss not in tops) else 'code'\n"
    "        sys.stdout.write(json.dumps({'ok': False, 'kind': kind, 'missing': miss,\n"
    "                                     'exc': type(e).__name__, 'at': m, 'tb': tb}) + '\\n')\n"
    "        raise SystemExit(3)\n"
    "sys.stdout.write(json.dumps({'ok': True}) + '\\n')\n"
)


def _run_import_sentinel(code_dir: Path) -> tuple[bool, str, str]:
    """在**有界子进程**里逐个 import `_SENTINEL_MODULES` ⇒ `(ok, kind, detail)`。

    `PYTHONPATH=<code_dir>`、`cwd=<code_dir>`；`kind` 只在 `ok=False` 时有意义（`env` / `code`）。
    为什么必须是子进程：① 隔离 —— 引导端 `sys.modules` 里可能已经装了别的版本的仓库模块，
    进程内 import 量的是**那份**、不是候选树；② 有界 —— `timeout=` 能连树杀，进程内 import
    没有取消手段。`detail` 是给人读的一手证据（`encoding` 显式 UTF-8：本模块不许依赖 `common`，
    就地写全，见 `common/proc.py` 的模块 docstring）。
    """
    env = dict(os.environ)
    prev = env.get("PYTHONPATH") or ""
    env["PYTHONPATH"] = str(code_dir) + ((os.pathsep + prev) if prev else "")
    env["BCITY_SENTINEL_MODULES"] = ",".join(_SENTINEL_MODULES)
    env["BCITY_SENTINEL_REPO_TOPS"] = ",".join(_SENTINEL_REPO_TOPS)
    try:
        proc = subprocess.run(
            [sys.executable, "-c", _SENTINEL_SCRIPT],
            cwd=str(code_dir),
            env=env,
            capture_output=True,
            encoding="utf-8",
            errors="replace",
            timeout=_SENTINEL_TIMEOUT_SEC,
            # ★ 2026-10-17：本模块**不许**依赖 `common`（从 GitHub raw 单独拉取）⇒ 就地写旗标
            # （与 `common/proc.py::run_capture` 同规）。`dict[str, Any]` 是给 mypy 看的：
            # 具体字面量 dict 会让 `run` 的重载匹配失败（`creationflags` 只接受 int，
            # 而 dict 展开证明不了 key）。
            **_NT_NO_WINDOW,
        )
    except subprocess.TimeoutExpired:
        # 挂住 ⇒ 这份树不能信任（换候选），**不是**环境缺件
        return False, "code", f"哨兵超时（>{_SENTINEL_TIMEOUT_SEC}s）"
    except OSError as e:
        # 起不了子进程 = 环境问题：换候选也换不来一个可用的解释器
        return False, "env", f"起不了哨兵子进程（{type(e).__name__}: {e}）"
    res = _last_json_object(proc.stdout or "")
    if proc.returncode == 0 and res.get("ok"):
        return True, "", ""
    tail = (proc.stderr or proc.stdout or "").strip().splitlines()[-6:]
    if res:
        kind = "env" if res.get("kind") == "env" else "code"
        miss = str(res.get("missing") or "")
        detail = f"{res.get('exc', '?')} @ {res.get('at', '?')}" + (f"（缺 {miss}）" if miss else "")
        tb = res.get("tb")
        if isinstance(tb, list) and tb:
            detail += "｜" + " / ".join(str(x) for x in tb)
        elif tail:
            detail += "｜" + " / ".join(tail)
        return False, kind, detail
    return False, "code", "｜".join(tail) or f"exit={proc.returncode}"


def _last_json_object(stdout: str) -> dict:
    """子进程 stdout 里最后一个 JSON 对象（读不到 ⇒ 空 dict）。"""
    for s in reversed(stdout.splitlines()):
        s = s.strip()
        if not s.startswith("{"):
            continue
        try:
            got = json.loads(s)
        except ValueError:
            continue
        if isinstance(got, dict):
            return got
    return {}


def _rmtree_confirmed(path: Path) -> None:
    """删到目标**确实不在**为止 —— `ignore_errors=True` 会吞掉 Windows 的文件锁失败。

    2026-11-21 全量门禁偶发 `_probe_candidate` 的 `cand.rename(code_root)` 抛
    `PermissionError`：前一行 `rmtree(code_root, ignore_errors=True)` 被杀毒/索引
    短暂占用吞掉，残留目录还站着，rename 就撞上去。这里短重试；重试仍删不掉就
    响亮报错，别把「删不掉」伪装成「换候选」。
    """
    for _ in range(5):
        (BOOT.rmtree or shutil.rmtree)(path, ignore_errors=True)
        if not path.exists():
            return
        time.sleep(0.02)
    raise OSError(f"[offline] 目录删不掉（被占用？）：{path}")


def _rename_with_retry(src: Path, dst: Path) -> None:
    """`src.rename(dst)` 撞 Windows 瞬时文件锁时短重试（AV / 索引扫刚解出的树）。

    2026-12-02 全量门禁复现：`_rmtree_confirmed(code_root)` 已把**目标**删干净，但
    `extractall` 刚写完的 `cand` 树里还有文件被扫描器持句柄 ⇒ `MoveFileEx` 直接
    `PermissionError: [WinError 5]`。删除侧的重试（`_rmtree_confirmed`）管不到这一半：
    Windows 对目录改名要求**整棵树**无打开句柄（POSIX 不受影响，本函数退化成一次 rename）。
    重试仍失败就抛 —— 换候选的前提是树完整搬过去，搬不了不能装作换过。
    """
    for i in range(10):
        try:
            src.rename(dst)
            return
        except PermissionError:
            if i == 9:
                raise
            time.sleep(0.05)


def _probe_candidate(code_root: Path, data: bytes) -> tuple[bool, str, str]:
    """把候选解到 `code_root`（**先解到旁路 `.cand` 再换名**：半截树不冒充代码树）并过哨兵。

    `(ok, kind, detail)` 见 `_run_import_sentinel`；解不开（坏 zip）算 `code` 类失败 —— 与
    「哨兵不过」同一条路：换下一个候选，而不是把 traceback 摔在用户脸上。
    """
    cand = code_root.with_name(code_root.name + ".cand")
    _rmtree_confirmed(cand)
    _rmtree_confirmed(code_root)
    cand.mkdir(parents=True, exist_ok=True)
    try:
        with zipfile.ZipFile(io.BytesIO(data)) as z:
            z.extractall(cand)
    except (OSError, zipfile.BadZipFile) as e:
        (BOOT.rmtree or shutil.rmtree)(cand, ignore_errors=True)
        return False, "code", f"解不开（{type(e).__name__}: {e}）"
    _rename_with_retry(cand, code_root)
    return _run_import_sentinel(code_root)

def _pack_code_sha(idx: dict) -> str:
    """包索引为 `code.zip` 背书的 sha：`code_sha256` → 退化 `parts["code.zip"].sha256` → `""`。"""
    got = str(idx.get("code_sha256") or "")
    if got:
        return got
    parts = idx.get("parts")
    rec = parts.get(CODE_NAME) if isinstance(parts, dict) else None
    return str(rec.get("sha256") or "") if isinstance(rec, dict) else ""


def _code_stream(
    pack: Path | None,
    root: Path | None,
    hub: str,
    token: str,
    idx: dict,
    log: Callable[[str], None],
) -> Iterator[tuple[str, bytes, str]]:
    """代码候选流（**惰性**）——`(来源, 字节, 索引背书 sha)`，按权威序：

      ① 任务包里的 `code.zip`（**权威源**；`expect` = 索引里那把 sha，空 = 老包没背书）；
      ② hub 的共享 `GET /code`（包里没有代码时才取；这一支**成为本段的新权威**）；
      ③ 本机产物 `<dest>/code.zip`（**最后兜底**，响亮 WARN —— 工具态本该以包为准）。

    惰性是有意的：旧实现是**急切**构造整张候选表 ⇒ 每个会话都白拉一次 hub 的 1.19MB 再丢掉。
    """
    if pack is not None:
        raw = _pack_member(pack, CODE_NAME)
        if raw is not None:
            yield f"任务包 {pack}", raw, _pack_code_sha(idx)
    if hub and token:
        try:
            got = _fetch_guarded(
                hub.rstrip("/") + "/code", _headers(token), log, "code.zip", PACK_TIMEOUT
            )
        except Exception as e:
            log(f"hub 取共享代码失败（{type(e).__name__}: {e}）——跳过它")
        else:
            yield f"hub {hub}/code", got, ""
    if root is not None and (root / CODE_NAME).is_file():
        try:
            live = (root / CODE_NAME).read_bytes()
        except OSError as e:
            log(f"读本机 {CODE_NAME} 失败（{e}）——跳过它")
            return
        log(
            f"WARN: 用本机产物的 {CODE_NAME} 兜底（工具态本该以任务包为准 —— 这份可能过时）"
        )
        yield f"本机产物 {root / CODE_NAME}", live, ""


def _sync_manifest_sha(
    root: Path, key: str, got: str, src: str, log: Callable[[str], None]
) -> None:
    """把 `<root>/manifest.json` 的 `key` 改写成 `got`（**原子**；旧值进对照行）。

    段级 manifest 不是「不可动的账」：`ArtifactStore.start` 每个会话本来就重写这段快照
    （`remote/artifacts.py`），而下游 `remote/download._ensure_code` / `ensure_ts_code` 按它
    键 `code_cache/<sha>/` 缓存并**逐字节对账** ⇒ 代码/TS 换了源就必须连它一起换，否则要么
    报「传输损坏」（cache miss），要么命中旧 cache **静默跑旧代码**（比报错更难查）。
    还没有 manifest（首次跑）⇒ 不动：`ArtifactStore.start` 稍后写的那份本来就是按当前代码来的。
    """
    if (root / MANIFEST_NAME).is_file():
        cur = _local_sha(root, MANIFEST_NAME, key)
    else:
        return
    if cur == got:
        return
    doc = _read_json_file(root / MANIFEST_NAME)
    if doc is None:
        return
    doc[key] = got
    path = root / MANIFEST_NAME
    tmp = path.with_name(path.name + ".tmp")
    tmp.write_text(json.dumps(doc, ensure_ascii=False, indent=1), encoding="utf-8")
    os.replace(tmp, path)
    log(f"段契约已改写: {MANIFEST_NAME} 的 {key} {_sha12(cur)} → {_sha12(got)}（来源 {src}）")


def _install_code(root: Path | None, data: bytes, src: str, log: Callable[[str], None]) -> None:
    """换码事务：字节写回 `<root>/code.zip` + 改写 manifest 的 `code_sha256`（见 `ensure_code`）。"""
    if root is None:
        return
    root.mkdir(parents=True, exist_ok=True)
    got = hashlib.sha256(data).hexdigest()
    live = root / CODE_NAME
    live_sha = hashlib.sha256(live.read_bytes()).hexdigest() if live.is_file() else ""
    if live_sha != got:
        live.write_bytes(data)
    _sync_manifest_sha(root, "code_sha256", got, src, log)


def ensure_code(
    pack: Path | None,
    log: Callable[[str], None],
    code_dir: str = CODE_DIR,
    *,
    dest: str | Path | None = None,
    hub: str = "",
    token: str = "",
) -> Path:
    """把本轮该跑的 `code.zip` 解到 `code_dir` 并插进 `sys.path`：**工具态取权威源**。

    候选序 = 任务包 → hub `/code` → 本机产物（plan/offline-code-authority-and-width B1，
    2026-10-14 改序）。`code.zip` 是**可重建的工具态**：权威源 = 本次 claim 的任务包（索引里
    `code_sha256` / `parts[…].sha256` 就是它的背书），其次 hub，**本机缓存只作最后兜底**。
    旧序（本机优先）会让一份「旧但自洽」的本机快照必然打败包里的新代码 —— 现场正是如此：
    本机 `worker/ppo/np_core.py` 已改、本机 `common/shard.py` 未改 ⇒ 直到训练前
    `import worker.ppo.engine` 才爆 `ImportError: cannot import name 'METRICS_NAME'`，
    而包里那份好代码连看都没看。**进度态**（plan/state/权重/shard）不受本函数影响。

    写死的两条判据：

      * 包里那份 sha ≠ 索引背书 ⇒ **硬拒**（包坏了；绝不静默降级到旧代码）；
      * 每个候选先过**导入哨兵**：`code` 类失败 ⇒ 换下一个（混血树在训练前就被拦下）；
        `env` 类失败（缺第三方）⇒ **放行 + WARN**（换候选也换不来一个 numpy）。
       全无可用 ⇒ `SystemExit`，**不写任何东西**。

    选定即执行**换码事务**（见 `_install_code`）：不回写 `<dest>/manifest.json` 的
    `code_sha256`，下游 `download._ensure_code` 会以「传输损坏」拒收或静默跑旧码。
    """
    root = Path(dest) if dest is not None else None
    idx = read_pack_index(pack) if pack is not None else {}
    code_root = Path(code_dir)
    tried: list[str] = []
    picked_src, picked = "", b""
    for src, data, expect in _code_stream(pack, root, hub, token, idx, log):
        got = hashlib.sha256(data).hexdigest()
        if expect and got != expect:
            raise SystemExit(
                "[offline] 任务包里的 code.zip 与索引对不上（包坏了；绝不静默降级）：\n"
                f"  实到 sha12={_sha12(got)} ≠ 索引背书 {_sha12(expect)}\n"
                "  出路：在控制台**重新导出**任务包，或换一个包（CFG.task_zip）"
            )
        ok, kind, detail = _probe_candidate(code_root, data)
        if ok:
            picked_src, picked = src, data
            break
        if kind == "env":
            log(f"哨兵未判定（环境缺件，换候选也换不来）——放行 {src}: {detail}")
            picked_src, picked = src, data
            break
        log(f"WARN: 候选 {src} 过不了导入哨兵（代码树内部不自洽）——换下一个：{detail}")
        tried.append(f"{src}: {detail}")
    if not picked:
        (BOOT.rmtree or shutil.rmtree)(code_root, ignore_errors=True)
        raise SystemExit(
            "[offline] 没有可用的 code.zip：任务包 / hub 共享代码 / 本机产物三处都没有"
            f"（产物目录 {root if root is not None else '(未给)'}）——去控制台导一次包并填 CFG.task_zip"
            + (("\n  " + "\n  ".join(tried)) if tried else "")
        )
    if str(code_root) not in sys.path:
        sys.path.insert(0, str(code_root))
    got12 = _sha12(hashlib.sha256(picked).hexdigest())
    log(f"代码就位: {code_root}（{len(picked)} bytes, sha12={got12}，来源 {picked_src}）")
    _install_code(root, picked, picked_src, log)
    return code_root


def ensure_ts_tree(pack: Path | None, log: Callable[[str], None], *, dest: str | Path) -> None:
    """把 TS 运行时树布置到产物目录（`<dest>/ts_code/` + `<dest>/ts_code.zip`）。

    权威序与 `code.zip` 同（B1/P2）：**包里的 `ts_code.zip` 是权威源**，本机那份只在包缺件
    时用。与权威源同字节 ⇒ 直接复用现有树（不重解，幂等）；不同 ⇒ 重铺树 + 把 manifest 的
    `ts_code_sha256` 改写成权威值（旧值进对照行）——下游 `download.ensure_ts_code` 按那把 sha
    键缓存/对账，不回写就报「传输损坏」，或旧 cache 命中静默跑旧 TS（rollout 与权重血统不符，
    读数看起来完全正常，只有 sha 能揭穿，评审 F4）。

    两处都没有 ⇒ 只 WARN（`run_standalone` 的 `ensure_ts_cache_layout` 也许还能兜到别处的树）。
    """
    root = Path(dest)
    raw = _pack_member(pack, TS_CODE_NAME)
    src = f"任务包 {pack}" if raw is not None else ""
    if raw is None and (root / TS_CODE_NAME).is_file():
        try:
            raw, src = (root / TS_CODE_NAME).read_bytes(), f"本机产物 {root / TS_CODE_NAME}"
        except OSError as e:
            log(f"读本机 {TS_CODE_NAME} 失败（{e}）——当作没有")
    if raw is None:
        if (root / TS_TREE_NAME).is_dir():
            log(f"TS 运行时用本机产物里的 {TS_TREE_NAME}/（不重解）")
            return
        log(
            f"WARN: 没有 TS 运行时（{root}/{TS_TREE_NAME} 与 {TS_CODE_NAME} 都缺）——"
            "rollout 起不来；把上一段的 ts_code/ 一起带过来，或给一个含它的包"
        )
        return
    got = hashlib.sha256(raw).hexdigest()
    live = root / TS_CODE_NAME
    live_sha = hashlib.sha256(live.read_bytes()).hexdigest() if live.is_file() else ""
    if live_sha == got and (root / TS_TREE_NAME).is_dir():
        log(f"TS 运行时与权威源同字节（{src}，sha12={_sha12(got)}）——复用本机 {TS_TREE_NAME}/")
    else:
        # ★ 2026-09-25 现场回归：**首次跑**时产物目录还不存在（它本来是 `run_loop`/`import_bundle`
        #   建的），而这里要往里写 `ts_code.zip` ⇒ 必须先把它建出来（否则未捕获的
        #   `FileNotFoundError: <dest>/ts_code.zip`，整个 cell 死在「代码就位」之后）。
        root.mkdir(parents=True, exist_ok=True)
        live.write_bytes(raw)
        tree = root / TS_TREE_NAME
        (BOOT.rmtree or shutil.rmtree)(tree, ignore_errors=True)
        tree.mkdir(parents=True, exist_ok=True)
        with zipfile.ZipFile(io.BytesIO(raw)) as z:
            z.extractall(tree)
        log(f"TS 运行时已就位: {tree}（{len(raw)} bytes, sha12={_sha12(got)}，来源 {src}）")
    _sync_manifest_sha(root, "ts_code_sha256", got, src, log)


def write_token_file(dest_dir: Path, token: str) -> str:
    """把 hub token 落成 0600 文件（走 `--hub-token-file`，不进 argv/ps/日志）。"""
    if not token:
        return ""
    dest_dir.mkdir(parents=True, exist_ok=True)
    p = dest_dir / "hub.token"
    p.write_text(token, encoding="utf-8")
    try:
        os.chmod(p, 0o600)
    except OSError:
        pass
    return str(p)


def write_lease_file(dest_dir: Path, lease: str) -> str:
    """把本课的租约 token 落成 0600 文件（`--hub-lease-file`，形状同 `write_token_file`）。

    为什么也要走文件：它是**权力**（P1-1：持它才能推进活动起点），与 hub token 同一量级的
    敏感物 ⇒ 不进 argv（`ps` 能看）/日志（`_redact` 名单也会盖到）。
    """
    if not lease:
        return ""
    dest_dir.mkdir(parents=True, exist_ok=True)
    p = dest_dir / "hub.lease"
    p.write_text(lease, encoding="utf-8")
    try:
        os.chmod(p, 0o600)
    except OSError:
        pass
    return str(p)



# ═══ part 6/12: 06_run — 跑一局：build_run_argv + run_one_course（产物） ═══
class RunArgvSpec(NamedTuple):
    """`build_run_argv` 的旋钮袋（P0-3：12 参 → 一个对象）。"""

    cfg: dict
    pack: Path | None
    dest: Path
    hub: str
    token_file: str
    resume_dir: str | Path | None = None
    local_first: bool = False
    lease_file: str = ""
    backup_root: str | Path | None = None
    outbox: str | Path = ""
    stop_file: str = ""
    floor_it: int = 0


def build_run_argv(spec: RunArgvSpec) -> list[str]:
    """run_loop 的 argv（纯函数，便于单测钉住回传/评估/锚点三组开关的形状）。

    `cfg["course"]` 在这一层恒是**单个**课程名（`run_one_course` 已把多课程列表拆开），
    它同时是补传的归位键（hub 侧 `<traj>/<课>/` 的目录名）与任务包名的一部分。

    `local_first=True`（本机已有产物）或根本没拿到包 ⇒ **不传 `--bundle`**：包不参与，
    plan/manifest/代码/TS 全从产物目录读（`run_loop.main` 允许 `--artifacts` 单独用）。
    这是本 plan 的核心动作：**不存在"包覆盖本机计划"这条路径**（评审 F1/F3）。
    """
    # 旧签名 12 参 → 一个 spec（P0-3）；下面一次展开，函数体逐字不动。
    cfg, pack, dest, hub = spec.cfg, spec.pack, spec.dest, spec.hub
    token_file, resume_dir = spec.token_file, spec.resume_dir
    local_first, lease_file = spec.local_first, spec.lease_file
    backup_root, outbox = spec.backup_root, spec.outbox
    stop_file, floor_it = spec.stop_file, spec.floor_it
    course = str(cfg.get("course") or "").strip()
    argv: list[str] = []
    if pack is not None and not local_first:
        argv += ["--bundle", str(pack)]
    argv += ["--artifacts", str(dest)]
    device = str(cfg.get("device") or "").strip()
    if device:
        argv += ["--device", device]
    if int(cfg.get("threads") or 0):
        argv += ["--threads", str(int(cfg["threads"]))]
    if int(cfg.get("max_iters") or 0):
        argv += ["--max-iters", str(int(cfg["max_iters"]))]
    if float(cfg.get("budget_sec") or 0):
        argv += ["--budget-sec", str(float(cfg["budget_sec"]))]
    # ★ 2026-10-24（用户口径）：高配云机的两个**训练侧**放大旋钮。缺省 1.0 = 不传
    #   （旧包/旧 argv 逐字不变）；只放大采样量与 PPO 更新遍数，不动评估语料。
    for _key, _flag in (("sample_mult", "--sample-mult"), ("epoch_mult", "--epoch-mult")):
        _raw = cfg.get(_key, 1.0)
        if _raw is None or _raw == "":
            _raw = 1.0
        try:
            _v = float(_raw)
        except (TypeError, ValueError) as e:
            raise ValueError(f"CFG.{_key} 必须是正数（当前 {_raw!r}）") from e
        if not math.isfinite(_v) or _v <= 0:
            raise ValueError(f"CFG.{_key} 必须是有限正数（当前 {_raw!r}）")
        if _v != 1.0:
            # `:g` 去掉 `2.0` 这类无意义尾零；数值本身不做四舍五入。
            argv += [_flag, f"{_v:g}"]
    # ★ 2026-10-28（云机轮换）：笔记本开关（`CFG["rotation"]`，三态）。
    #   缺省 `auto`（= 跟随计划）**不进 argv** —— 旧包/旧 argv 逐字不变；只有显式
    #   `on` / `off` 才传（`off` 会把计划里的轮换降级成全关采样，并在账本里留痕）。
    _rot = str(cfg.get("rotation") or "auto").strip().lower() or "auto"
    if _rot not in ("auto", "on", "off"):
        raise ValueError(f"CFG.rotation 只认 auto / on / off（当前 {_rot!r}）")
    if _rot != "auto":
        argv += ["--rotation", _rot]
    # rollout 并行局数：缺省（不传）= 按云机核数 `cpu_worker_slots`（≤4 核全给，否则
    # max(cores−2, cores×0.8)），与云机 eval 同一口径。
    # 传了就完全按它——两边都不为对方预留，因为两者**真交替**（`remote/plan_run.maybe_cloud_eval`
    # 提交后有界等本轮评估收线，见那里的 EVAL_ALTERNATE_WAIT_SEC：两条腿同时开满会把单局
    # 墙钟推过 5s 硬顶，2026-09-25 云机卡死就是这么来的）。
    if int(cfg.get("rollout_workers") or 0):
        argv += ["--rollout-workers", str(int(cfg["rollout_workers"]))]
    # 云机 A 层评估（`eval_on_cloud`）：语料/口径全部由课程（随包的 course.jsonc）决定，
    # 这里只传两个执行面旋钮（并发/单局超时）——不在 notebook 里重复一遍语料定义。
    # ★ 2026-10-03（plan/auto-offline-handoff U5）：缺省改 **True**，与 notebook 的 CFG 同值
    # （此前两处不一致：notebook 默认 True、这里写死 False ⇒ 非 notebook 调用方静默少跑评估）。
    if bool(cfg.get("eval_on_cloud", True)):
        argv += ["--eval-on-cloud"]
        if int(cfg.get("eval_slots") or 0):
            argv += ["--eval-slots", str(int(cfg["eval_slots"]))]
        if float(cfg.get("eval_game_timeout_sec") or 0):
            argv += ["--eval-game-timeout-sec", str(float(cfg["eval_game_timeout_sec"]))]
    # 续跑锚点（hub 递回的最新「同轮齐全」轮次）：有它就从那儿接，没有就从包自带起点。
    if resume_dir and Path(resume_dir).is_dir():
        argv += ["--resume-dir", str(resume_dir)]
    # 网络侧备份抽屉（★ 2026-10-14，plan/offline-local-disk-first §3.4 C1）：产物落本地盘之后，
    # 「这一轮的产物没能回传给 hub」是**唯一**该写网络盘的时机（每轮观测 + 段末 sweep）。
    if backup_root:
        argv += ["--backup-root", str(backup_root)]
    if outbox:
        # ★ 2026-10-23（plan/push-mode-notebooks §6.4 / P1-9）：push 腿的**唯一**出口是本地
        # outbox —— 与 `--no-deliver` 同时给是**有意**的：`--outbox` 的语义就是「只关 HTTP
        # 补传，outbox 必须活」（P0-1 的不变量，见 `deliver_proc.make_deliverer`）。
        # 同时**不传** `--hub-url`：传了就会把这条腿变回 HTTP 补传（而 push 包里不带 token）。
        argv += ["--outbox", str(outbox), "--no-deliver"]
        if int(floor_it or 0) > 0:
            # ★ 2026-10-24（F7）：hub 已有的最高一轮（任务包的 resume_it）——
            # `it <= floor` 的轮不物化（否则整段重跑会白写几十 MB 的已知轮）。
            argv += ["--floor-it", str(int(floor_it))]
    elif bool(cfg.get("live_backfeed", True)) and hub and token_file:
        argv += ["--hub-url", hub, "--hub-token-file", token_file]
        # 补传的**归位键**（多课程 hub 必需）：`CFG.course` 就是控制台里那门课的名字，
        # 也是 hub 侧 `<traj>/<课>/` 的目录名（hub 靠它把每一轮落进正确的课程目录）。
        # 缺了它，多课程 hub 会以「无法归属课程」把每条补传拒掉（400）——训练不受影响，
        # 但控制台上看不到段内进度，只剩「跑完自己下载导入」那条路。
        if course:
            argv += ["--hub-course", course]
        # ★M1b / P1-1：本课的租约 token → 补传体里的 `lease_token`。**没有它照样跑**
        # （补传照落、只是不推进活动起点：hub 侧 `offline_advance_ok` 的三态之一），
        # 所以缺租约（老 hub / 没 claim 成）不是错误。
        if lease_file:
            argv += ["--hub-lease-file", lease_file]
    else:
        argv += ["--no-deliver"]
    # 取消（worker 的 `/offline/push/cancel` 写这个文件）：`plan_run` 在**轮边界**看它。
    if stop_file:
        argv += ["--stop-file", str(stop_file)]
    return argv


def _prepare_roots(
    cfg: dict, course: str, multi: bool, log: Callable[[str], None]
):
    """工作目录 + 两个产物根（网络侧 / 本地根）+ 备份恢复。"""
    deliverable = BOOT.load_deliverable()
    # 本课自己的 cfg：`course` 恒是**单个字符串**（下游放包路径/交付物名/`--hub-course`
    # 都按它拼；传原样的列表会拼出 "['a', 'b']" 这种目录名）。
    ccfg = {**cfg, "course": course}
    work = deliverable.net_root(cfg, course, multi=multi)
    work.mkdir(parents=True, exist_ok=True)
    log(f"工作目录（网络侧：下载缓存/任务包/job 目录）: {work}")
    # ── 两个根（★ 2026-10-14，`plan/offline-local-disk-first` §3.2 / 评审 P0-1）────────────
    # 拍板-1 的**生效点在这里**：产物的落点由 `--artifacts` 决定（`offline_boot` 无条件传），
    # 而不是 `resolve_artifact_dir` 的默认分支（那条在生产路径上从不被求值）。网络侧产物根
    # 只喂 C1 备份与 B4 交付面 —— 补传全成功的一段，它一个字节都不写。
    net = Path(deliverable.net_artifacts_dir(cfg, course, multi=multi))
    # `rounds` 只喂 B2 的容量判据（`resolve_local_root` 的 `artifact_need_bytes`）：本段的轮数
    # 上限就是 `CFG.max_iters`（下面 `build_run_argv` 把它当 `--max-iters` 用），取不到 ⇒ 缺省段长。
    dest, dest_why = deliverable.resolve_local_root(
        ccfg, course, multi=multi, rounds=int(ccfg.get("max_iters") or 0)
    )
    if dest_why:
        # 拍板-2：取不到本地盘就回落网络盘 + **响亮一行**（不改成响亮失败：产物根没有第二处落脚）
        log(f"WARN 本地产物根不可用（{dest_why}）⇒ 本段产物回落网络盘：{dest}")
    else:
        log(f"产物根: {dest}（本地盘）｜网络侧只作备份/交付面: {net}")
    if Path(dest) != net:
        # 恢复腿必须在下面 `local_artifacts(dest)` **之前**：它决定「本机优先还是取包起跑」。
        restore_from_backup(dest, net / deliverable.BACKUP_DIR_NAME, log)
    return deliverable, ccfg, work, net, dest


def _choose_pack(ctx: types.SimpleNamespace) -> tuple[Path | None, bool, bool, dict, Path]:
    """本机优先 vs 收包的判定；返回 `(pack, adopt, local_first, idx, 产物根)`。

    `产物根` 可能与 `ctx.dest` 不同：产物根里是**别的课**的进度时（课程身份判据见
    `local_belongs_to_course`），本课产物改落 `<dest>/<课>`，老产物一个字不动。
    """
    local = (BOOT.local_artifacts or local_artifacts)(ctx.dest)
    explicit_zip = str(ctx.ccfg.get("task_zip") or "").strip()
    force_pack = bool(ctx.ccfg.get("force_pack", False)) or bool(explicit_zip)
    if (ctx.dest / STATE_NAME).is_file() and local is None:
        # 半截产物目录：让包进来会**重置**本机 state（`ArtifactStore.start` 在 run_id/plan_sha
        # 不符时重开一段）⇒ 本机 `it-NNN/` 被重跑覆盖，比丢进度严重。这里响亮拒，不猜。
        raise SystemExit(
            f"[offline] 本机产物目录不完整（{ctx.dest}）：有 {STATE_NAME} 但缺 "
            f"{PLAN_NAME}/{MANIFEST_NAME}。让任务包补齐会重置本机进度并**重跑**已跑过的轮次。\n"
            "  ① 想接着本机进度跑：把缺的件找回来（上一轮的产物/备份）；\n"
            f"  ② 想用包从头跑：清空 {ctx.dest}（或换 CFG.work_dir）后重跑本 cell。"
        )
    # 本机有产物（且人没显式点名包）⇒ 取包**不等待**：它是判据的输入，不是起点。
    has_local = local is not None and not force_pack
    # ★ 类型上显式可为空：push 分支给的是 `Path`，pull 分支给的是 `obtain_pack()`（可能 None）。
    pack: Path | None = None
    adopt = False
    if ctx.push_mode:
        # ★ W4（P1-9）：包与锚点由 hub 的任务包给 —— 这里一个网络调用都不发。
        # 缺包是**任务侧的错误**（服务端已在收包时校验过 sha256），响亮拒而不是就地��包。
        if not ctx.assigned_pack or not Path(ctx.assigned_pack).is_file():
            raise SystemExit(
                f"[offline-push] 任务包缺失（{ctx.assigned_pack or '未给'}）——push 腿不从 hub 取包；"
                "这是服务端收包时该拦下的错误（删掉任务目录、让 hub 重派）"
            )
        pack = Path(ctx.assigned_pack)
        # 同一段的中途重启（worker 重启 / 子进程重拉）⇒ 本机产物才是权威：不再回放包里的
        # 计划/清单（与 `local_first` 同义），否则 `ArtifactStore.start` 会按包重开一段。
        local_first = local is not None
        ctx.log(
            f"push 腿：使用 hub 派发的任务包 {pack.name}"
            + ("（本机已有产物 ⇒ 沿用本机计划，包只作代码/TS 来源）" if local_first else "")
        )
    elif has_local and local is not None:  # 写出来给类型收窄
        ctx.log(
            f"本机已有产物 it{local['last_it']}（计划 it{local['start_it']} → it{local['end_it']}，"
            f"run={local['run_id'] or '-'}）——取包只为判一件事：它是不是本机进度的加长段"
        )
        pack = (BOOT.obtain_pack or obtain_pack)(
            ctx.ccfg, ctx.creds, ctx.log, ctx.work, stop=ctx.keepalive_stop, optional=True, lease=ctx.lease
        )
        if pack is None:
            ctx.log("本机优先：这次没取到任务包 —— 代码/TS 从产物目录取，回传 best-effort")
    else:
        if local is None:
            ctx.log(f"本机没有可续跑的产物（{ctx.dest}）——按老规矩取包起跑")
        pack = (BOOT.obtain_pack or obtain_pack)(
            ctx.ccfg, ctx.creds, ctx.log, ctx.work, stop=ctx.keepalive_stop, lease=ctx.lease
        )

    # ── 产物根的课程身份（★ 2026-11-22 现场：g10-press 停课后被 g9-def 续训）────────────
    # 「本机优先」的隐含前提是**同一门课**：产物根是机器级的，而 hub 每次重启都可能派另一门课
    # （停课的那门仍在盘上）。判据不符 ⇒ 不以它为续跑点，并把本课产物落到课程子目录
    # （老产物一个字不动：它属于另一门课，覆盖它等于把别人的账本抹掉）。
    dest = Path(ctx.dest)
    if local is not None:
        belongs, why = local_belongs_to_course(local, ctx.course, pack)
        if belongs is False:
            ctx.log(
                f"★ 本机产物**不是这门课**的（{why}）—— 不拿它当续跑点："
                f"hub 派的在训课程 = {ctx.course}"
            )
            if pack is None:
                raise SystemExit(
                    f"[offline] 产物根 {ctx.dest} 里是**别的课**的进度（{why}），"
                    f"而这次要跑 {ctx.course} 又取不到它的任务包。\n"
                    f"  ① 想跑这门课：等 hub 可达后重跑（包到了会自动改落 {dest / ctx.course}）；\n"
                    f"  ② 想接着那门课跑：把 CFG.course 改回它；\n"
                    f"  ③ 想清掉旧产物：自行清空 {ctx.dest}（本 cell 绝不代删）。"
                )
            dest = Path(ctx.dest) / ctx.course
            ctx.log(f"⇒ 本课产物改落课程子目录：{dest}（老产物一个字不动）")
            # 该课自己的网络盘抽屉照旧是恢复源：本地空 ⇒ 把没回传的轮次接回来
            restore_from_backup(dest, Path(ctx.net) / ctx.deliverable.BACKUP_DIR_NAME, ctx.log)
            local = (BOOT.local_artifacts or local_artifacts)(dest)
            has_local = local is not None and not force_pack
            if local is not None:
                ctx.log(
                    f"⇒ 该课自己的产物在（it{local['last_it']}，"
                    f"计划 it{local['start_it']} → it{local['end_it']}）—— 照常本机优先"
                )
    if local is not None and force_pack:
        ctx.log(
            f"CFG.{'task_zip' if explicit_zip else 'force_pack'} 显式指定 ⇒ 用包覆盖本机计划/清单"
            f"（本机 it{local['last_it']}，计划 it{local['start_it']}→it{local['end_it']}）"
        )
    if ctx.push_mode:
        local_first = local is not None  # 判据同上：包是**任务**不是候选
    else:
        if has_local and pack is not None and local is not None:
            adopt = pack_extends_local(local, read_pack_plan(pack))
        local_first = has_local and not adopt
    if adopt and local is not None:
        ctx.log(
            f"包是本机进度的**加长段**（同起点 it{local['last_it']}、终点更长）⇒ 收包："
            "换段只往后接，本机已有的轮次一条不重跑"
        )

    idx: dict = {}
    if pack is not None:
        idx = read_pack_index(pack)
        ctx.log(
            f"任务包: {idx.get('run_id')} it{idx.get('it')} → it{idx.get('end_it')}"
            f"（commit {_sha12(idx.get('commit'))}，{idx.get('created_at')}）"
        )
        in_name = course_from_pack_name(pack)
        if in_name and in_name != ctx.course:
            raise SystemExit(
                f"[offline] 文件名里的课程（{in_name}）与 CFG.course（{ctx.course}）不一致 —— "
                "跑错课的包会把权重接在别的课程账本上。确认是它就把 CFG.course 改对，"
                "否则去控制台导正确那门课的包"
            )
        if local is not None:
            ctx.log(describe_local_vs_pack(local, idx, adopt=adopt))
    if local_first and local is not None and local["last_it"] >= local["end_it"]:
        ctx.log(
            f"本机段落已完成（it{local['last_it']} ≥ end_it{local['end_it']}）——"
            "run_loop 会立刻收尾（不再跑轮次）；要用新段请清空产物目录、等新包，或置 "
            "CFG.force_pack=true"
        )
    return pack, adopt, local_first, idx, dest


def _probe_hub(ccfg: dict, creds: dict, token: str, log: Callable[[str], None], push_mode: bool) -> str:
    """hub 探活**只做一次**（回传 / 锚点 / 代码兜底共用同一个结论）；push 腿不探。"""
    hub = ""
    # hub 探活**只做一次**：回传、续跑锚点、代码兜底三条腿共用同一个连通性结论（它们都是
    # 「hub 此刻在不在」的问题，探两次只会让日志里出现两个可能不一致的结论）。
    # ★ push 腿**不探**：这条链的方向是 hub 调 worker；在这里发一个出站探活只会在用户说的
    # 「hub 入站隧道不稳定」那一侧多一次失败（而且它一旦偶然通了，就会把这条腿悄悄改回
    # HTTP 补传 —— P0-1 的同一种病）。
    if not push_mode:
        for cand in (BOOT.hub_candidates or hub_candidates)(ccfg, creds):
            if (BOOT.probe_hub or probe_hub)(cand, token, log):
                hub = cand
                break
    else:
        log("push 腿：跳过 hub 探活（方向是 hub 来拉；本段零出站控制请求）")
    return hub



class DeliverSpec(NamedTuple):
    """`_deliver` 的旋钮袋（P0-3：8 参 → 一个对象）。

    失效面：`dest` 与 `net` 相邻（本地产物根 vs 网络/备份侧）——互换后备份抽屉判定看错目录、
    zip 打错位置；`hub` 与 `push_mode` 互换让「有 hub」读成 bool、push 档读成地址串。
    """

    deliverable: types.ModuleType
    ccfg: dict
    dest: Path
    net: Path
    course: str
    hub: str
    push_mode: bool
    log: Callable[[str], None]

def _deliver(spec: DeliverSpec) -> None:
    """段末交付面：按「无 hub / 有备份抽屉 / 显式 download_dir」决定打不打 zip。"""

    deliverable, ccfg = spec.deliverable, spec.ccfg
    dest, net, course = spec.dest, spec.net, spec.course
    hub, push_mode, log = spec.hub, spec.push_mode, spec.log
    drawer = Path(net) / deliverable.BACKUP_DIR_NAME
    explicit_dl = bool(str(ccfg.get("download_dir") or "").strip())
    if push_mode:
        # 交付面 = outbox（hub 来拉）+ 本地产物目录；在慢挂点上再拷一个大 zip 只会多一次
        # 「看起来挂住」的等待，而那正是 push 模式要移除的那类等待。
        log(f"push 腿：本段产物在 {dest}；outbox 是交付面，不打 deliver zip")
        got = None
    elif hub and not explicit_dl and not drawer.exists():
        log(
            f"本段产物在本地根 {dest}（补传全成功 ⇒ 没有交付档）；要一份能导入控制台的 zip，"
            "点 notebook 底部那个「中途取回」cell（或显式给 CFG.download_dir）"
        )
        got = None
    else:
        if not hub:
            log(f"本段无 hub（纯手工递送）：产物只在本地根 {dest}，会话结束即失——仍落一次交付物")
        elif drawer.exists():
            log(f"网络侧有备份抽屉（{drawer}）⇒ 收尾仍打一份交付物（那些轮次没能回传）")
        got = deliverable.package_deliverable(dest, course, deliverable.download_dir(ccfg), log)
    if hub:
        log(
            "轮次已尽力回传给 hub（控制台按课程账户看进度）；"
            + ("上面的 zip 是**兜底**：hub 掉线时用它导入" if got else f"备份包没打出来，产物目录还在：{dest}")
        )
    elif got:
        log(
            f"纯离线完成。下一步：把上面的 `{got.name}` 下载到本机 → 控制台「导入产物」上传 "
            "→ 自动起 A 层评估"
        )
    else:
        log(f"纯离线完成，但没打出交付物 zip（见上面的报错）—— 产物目录还在：{dest}")



class CourseRunSpec(NamedTuple):
    """`run_one_course` 的旋钮袋（P0-3：15 参 → 一个对象）。"""

    cfg: dict
    creds: dict
    log: Callable[[str], None]
    keepalive_stop: Any
    course: str
    multi: bool = False
    run_loop_main: Callable[[list[str]], int] | None = None
    lease: str = ""
    progress: dict | None = None
    push_mode: bool = False
    assigned_pack: str | Path | None = None
    assigned_resume: str | Path | None = None
    push_outbox: str | Path = ""
    stop_file: str = ""
    push_floor_it: int = 0


class _CoursePrep(NamedTuple):
    """`run_one_course` 的前置产物：根目录决策 + 选中的包。"""

    ccfg: dict
    work: Path
    net: Path
    dest: Path
    pack: Any
    local_first: bool


class _CourseTargets(NamedTuple):
    """启动一门课所需的身份/落点/argv 输入。"""

    ccfg: dict
    hub: str
    token: str
    run_loop_main: Callable[[list[str]], int]
    resume_dir: Path | None
    tok_file: str
    lease_file: str


def _resolve_course_targets(
    spec: CourseRunSpec, prep: _CoursePrep, log: Callable[[str], None]
) -> _CourseTargets:
    """hub/代码/设备/续跑锚点/回传凭据 → 启动目标（顺序与原函数逐字一致）。"""
    ccfg = prep.ccfg
    creds = spec.creds
    token = str(creds.get("HUB_TOKEN") or "")
    hub = _probe_hub(ccfg, creds, token, log, spec.push_mode)

    (BOOT.ensure_code or ensure_code)(prep.pack, log, dest=prep.dest, hub=hub, token=token)
    (BOOT.ensure_ts_tree or ensure_ts_tree)(prep.pack, log, dest=prep.dest)
    from remote.notebook_runtime import resolve_device  # code.zip 已在 sys.path 上

    run_loop_main = spec.run_loop_main
    if run_loop_main is None:
        from remote.run_loop import main as _run_loop_main

        run_loop_main = _run_loop_main
    if not str(ccfg.get("device") or "").strip() or str(ccfg["device"]).strip() == "auto":
        # `auto` 不能原样传下去（下游不认这个名字，2026-09-15 事故）——先解析成 cuda/tpu/cpu。
        ccfg = {
            **ccfg,
            "device": resolve_device(
                {
                    "device": ccfg.get("device", "auto"),
                    "use_multi_gpu": bool(ccfg.get("use_multi_gpu", True)),
                },
                log,
            ),
        }

    resume_dir: Path | None = None
    if spec.push_mode:
        # 锚点由任务包给（hub 侧的 `resume_anchor` 已铺成 `resume/it-NNN/`）——不取。
        anchor = Path(spec.assigned_resume) if spec.assigned_resume else None
        if anchor is not None and anchor.is_dir():
            resume_dir = anchor
            log(f"push 腿：用任务包里的续跑锚点 {anchor}")
    elif hub:
        # 续跑锚点：hub 手里可能有更新的（自回传 / 人工导入的）完整轮次。先取它，
        # 再交给 run_loop——于是「重领任务」= 从最新进度接着跑，而不是从头重跑。
        resume_dir = (BOOT.fetch_resume or fetch_resume)(
            hub, token, spec.course, prep.work / "resume", log
        )
    # ★ `tok_file` 必须先置空：`live_backfeed=False`（或 hub 不可达）时下面不会赋值，
    #   而它又被传进 `build_run_argv`——原来那条路会 `NameError`（纯离线盘一直没跑到）。
    tok_file = ""
    lease_file = ""
    if spec.push_mode:
        log(
            f"push 腿：产物只落本地 outbox（{spec.push_outbox or '未指定'}）"
            "——hub 自己来拉，不做 HTTP 回传"
        )
    elif bool(ccfg.get("live_backfeed", True)):
        if hub:
            tok_file = write_token_file(prep.work, token)
            lease_file = write_lease_file(prep.work, spec.lease)
            log(f"实时回传开启 → {hub}（每轮 best-effort 推产物）")
        else:
            log("实时回传开着，但此刻够不着 hub —— 改为纯离线（产物照样逐轮落盘）")
    else:
        log("实时回传关闭（CFG.live_backfeed=False）—— 跑完统一打包，手动下载导入")
    return _CourseTargets(ccfg, hub, token, run_loop_main, resume_dir, tok_file, lease_file)


def _build_course_argv(
    spec: CourseRunSpec,
    prep: _CoursePrep,
    targets: _CourseTargets,
    backup_root: Path | None,
    log: Callable[[str], None],
) -> list[str]:
    """`remote.run_loop` 的 argv（备份抽屉/push outbox/stop/floor 的开关都在这里）。"""
    argv = build_run_argv(
        RunArgvSpec(
            targets.ccfg,
            prep.pack,
            prep.dest,
            targets.hub,
            targets.tok_file,
            targets.resume_dir,
            local_first=prep.local_first,
            lease_file=targets.lease_file,
            # 备份抽屉（C1）的落点：网络侧产物根下。没有 hub 时这条腿不存在（补传账本都没有）
            # ⇒ 传了也只是个路径，不写任何东西。push 腿也不立抽屉：outbox 本身就是耐久副本。
            backup_root=backup_root,
            outbox=spec.push_outbox if spec.push_mode else "",
            stop_file=spec.stop_file if spec.push_mode else "",
            floor_it=int(spec.push_floor_it or 0) if spec.push_mode else 0,
        )
    )
    log("开始训练：python -m remote.run_loop " + " ".join(_redact(argv)))
    return argv


def _attach_course_progress(
    spec: CourseRunSpec,
    prep: _CoursePrep,
    targets: _CourseTargets,
    log: Callable[[str], None],
) -> Callable[[], str] | None:
    """轮内打点层：push 腿写文件，hub+租约腿走 HTTP pinger；否则不挂。"""
    # ★M3 / Q2：把轮内打点层挂上（只在这时候才可能：hub 可达 ∧ 领到租约）——快照侧的完成
    # 事件（`plan_run` 的轮边界 / `iter_rollout` 的每 N 局完）会经
    # `common.progress_hook` 找到它。`finally` 里**必须撤销注册**：同一会话后面还要跑别的课，
    # 留着一个指向上一课的 URL 的打点层就会把下一段的进度报到别人账上。
    if spec.push_mode and spec.push_outbox:
        # push 腿的打点落**文件**（`/offline/push/progress` 的读面就是它）：不节流 ——
        # 写几百字节比一次 HTTP POST 便宜几个数量级，节流只会让 hub 看到更慢的进度。
        return install_local_progress_sink(
            Path(spec.push_outbox) / OFFLINE_PUSH_PROGRESS_NAME, log
        )
    if targets.hub and spec.lease:
        return (BOOT.install_progress_pinger or install_progress_pinger)(
            PingerSpec(
                targets.hub,
                targets.token,
                spec.course,
                spec.lease,
                log,
                # 409 expired/taken ⇒ 重新领一次（评审 F1 / plan §4.2-2）：旧口径是整段哑。
                reclaim=lambda: _reclaim_lease(
                    targets.hub, targets.token, spec.course, prep.work, log
                ),
            )
        )
    return None


def _run_course_loop(
    run_loop_main: Callable[[list[str]], int],
    argv: list[str],
    dest: Path,
    course: str,
    progress: dict | None,
    detach_progress: Callable[[], str] | None,
    log: Callable[[str], None],
) -> int:
    """跑 `run_loop`（含 CodeChangedError 的人话翻译），收尾撤打点并回填租约结局。"""
    try:
        try:
            rc = int(run_loop_main(argv) or 0)
        except Exception as e:
            # ★ 2026-10-29（现场：同 kernel 重跑 cell ⇒ `CodeChangedError` 裸抛，看着像崩溃）：
            #   `remote/worker.py` 的 `_ACTIVE_CODE_SHA` 是**进程级**的——本 kernel 上一段导入的
            #   代码若与这一段的任务包/commit 不同，第一轮就被守卫拒跑（它拒得对：继续跑会用旧
            #   代码产出「看似正常」的结果）。但 remedy 在日志里从来没写过，而人第一反应是
            #   「重跑这一格」。这里翻成一句可执行的：**必须换进程**。
            #   按类名判而不 import：本模块是 standalone 运输单元（顶层不许 import 本仓代码）。
            if type(e).__name__ == "CodeChangedError":
                raise SystemExit(
                    "[offline] 本 kernel 已经 import 过**上一段的代码**（"
                    f"{str(getattr(e, 'loaded_sha', ''))[:12]}…），本段要求 "
                    f"{str(getattr(e, 'job_sha', ''))[:12]}…——同 kernel 重跑本 cell **不会**"
                    "重新导入模块。处置：Runtime → Restart session（或换新会话）后再跑本格；"
                    "本地产物与会话无关（/tmp 若被清，本机会从网络盘备份或任务包锚点续跑）。"
                ) from e
            raise
        log(f"run_loop 退出 rc={rc}；产物目录 {dest}")
        # 段末补记课程身份（新起的段到这里才有三件；写不下只降级，不影响 rc）。
        claim_local_course(dest, course, log)
        return rc
    finally:
        if detach_progress is not None:
            outcome = detach_progress()
            if progress is not None:
                progress["outcome"] = outcome


def run_one_course(spec: CourseRunSpec) -> int:
    """跑**一门课**的整段：取包 → 引导代码 → `remote.run_loop` → 打交付物；返回 rc。

    `multi=True`（同一会话里还有别的课）时工作目录再套一层课程名——见 `course_work_dir`。
    `run_loop_main` 是测试用的注入点（生产走 `remote.run_loop.main`）。
    `lease` = 本课的租约 token（`_run_batch` 领到后传进来）：取包要带它（P1-2 的 live hold 门），
    空值只在「没领租约/老 hub」时出现。
    `progress` 非空时，本段结束会把打点层给出的**租约结局**写进去（`{"outcome": …}`，
    ★M3：`revoked` ⇒ 本会话别再领这一课）；不传就是纯观测腿。

    ★ 2026-10-23（`plan/push-mode-notebooks` §6.4 / W4，P1-9）：`push_mode=True` 是**同一段代码**
    的另一种起点 —— hub 已经把包/锚点/outbox 都给定了（worker 服务端收的任务包），所以这条腿
    **不探 hub、不取包、不取锚点、不装 HTTP 打点、不打交付 zip**；训练进度写
    `<outbox>/progress.json`，产物写进 `--outbox`（`LocalOutboxDeliverer`）。

    为什么不另写一份 `run_push_course`：这两条路的差异是**输入来源**，而本函数里最容易出错的
    东西（两个产物根、半截目录闸、本机优先、code.zip 引导、argv 装配）两边逐字相同 —— 复制一份
    就等着两边漂开（P1-9 的原始动机就是「不要让 push 分支变成半成品」）。
    """
    # 旧签名 15 参 → 一个 spec（P0-3）；下面一次展开，函数体逐字不动。
    cfg, creds, log = spec.cfg, spec.creds, spec.log
    keepalive_stop, course, multi = spec.keepalive_stop, spec.course, spec.multi
    lease, progress = spec.lease, spec.progress
    push_mode, assigned_pack = spec.push_mode, spec.assigned_pack
    deliverable, ccfg, work, net, dest = _prepare_roots(cfg, course, multi, log)

    # ── 本机优先：产物目录三件齐全 ⇒ 不让包改写这一段的计划/清单（plan §3 判定表）──
    #    ★ 2026-10-14 收紧（plan/offline-segment-restart §2-J1）：**包是本机进度的加长段时收包**。
    #    人在控制台「停课 → 改大 iters → 开课」= 明确要下一段，而控制台那一步会把包重打一份
    #    ⇒ 这里看到的就是「起点 = 本机 last_it、终点更长」。不收它，云机会拿旧段的计划跑成
    #    「本机段落已完成」的 noop（本次现场：`续跑起点 it100（计划 it0 → it100）`）。
    # 为什么决策住在这里（而不是 `run_loop`/`bundle`）：notebook 每次会话都从 GitHub raw
    # 刷新本文件，而 `remote.run_loop`/`remote.bundle` 来自**代码快照**（= 本机优先要保护的
    # 那份，可能很旧）——把新参数传给旧快照只会 argparse 崩或静默退化（评审 F1）。
    pack, adopt, local_first, idx, dest = _choose_pack(
        types.SimpleNamespace(
            ccfg=ccfg,
            creds=creds,
            log=log,
            work=work,
            dest=dest,
            course=course,
            keepalive_stop=keepalive_stop,
            lease=lease,
            push_mode=push_mode,
            assigned_pack=assigned_pack,
            # 课程身份判据不符时要把本课产物改落 `<dest>/<课>`：那一步要「恢复源」的两个根。
            deliverable=deliverable,
            net=net,
        )
    )
    # 产物根记上本课的名字：下次重启（可能派了别的课）判「这批产物是谁的」就靠它。
    # 只在本机已有本课产物时写得上（三件齐才写）——新起的段由 run_loop 写完后补记。
    claim_local_course(dest, course, log)

    prep = _CoursePrep(ccfg, work, net, dest, pack, local_first)
    targets = _resolve_course_targets(spec, prep, log)
    # 备份抽屉（C1）的落点：网络侧产物根下。没有 hub 时这条腿不存在（补传账本都没有）
    # ⇒ 传了也只是个路径，不写任何东西。push 腿也不立抽屉：outbox 本身就是耐久副本。
    backup_root = None if push_mode else net / deliverable.BACKUP_DIR_NAME
    argv = _build_course_argv(spec, prep, targets, backup_root, log)
    detach_progress = _attach_course_progress(spec, prep, targets, log)
    rc = _run_course_loop(
        targets.run_loop_main,
        argv,
        dest,
        course,
        progress,
        detach_progress,
        log,
    )

    # ── 段末交付面（★ 2026-10-14 B4 / 评审 P0-2 + 拍板-3）─────────────────────────────
    # 常态（补传全成功）**不许**把一个大 zip 拷到慢挂点上 —— 那正是本计划要移除的那类等待。
    # 只有三种情形才落交付档：① **没有 hub**（纯手工递送：产物只在本地根，交付档是唯一动线）；
    # ② 网络侧**有备份抽屉**（= 有轮次没送出去，人需要一份能导入控制台的包）；③ 人显式点了
    # `download_dir`（那块钱由人主动付）。
    _deliver(DeliverSpec(deliverable=deliverable, ccfg=targets.ccfg, dest=dest, net=net, course=course, hub=targets.hub, push_mode=push_mode, log=log))
    return rc

# ═══ part 7/12: 07_queue — 队列面：任务清单 / 认领 / 心跳 / 进度端点 / 重新领租约 ═══
def _json_dict(raw: bytes) -> dict:
    """小 JSON 应答 → dict（解不开 → `{}`：一个坏应答不该把取包/排队流程炸掉）。"""
    try:
        doc = json.loads(raw.decode("utf-8", "replace"))
    except ValueError:
        return {}
    return doc if isinstance(doc, dict) else {}


def _post_json(url: str, token: str, log: Callable[[str], None], *, timeout: float = PING_TIMEOUT) -> tuple[int, dict]:
    """小 JSON POST（带 Bearer）→ `(状态码, dict)`；`HTTPError` → `(码, 正文 dict)`；连不上 → `(0, {})`。

    为什么不用 `_fetch_guarded`：那是给**大 body**（几 MB 任务包）准备的停滞/低速护栏；
    这里是几百字节的控制消息，且要的是「失败也要拿到状态码与正文」（护栏会抛）。
    """
    req = urllib.request.Request(
        url, data=b"", method="POST", headers=_headers(token)
    )
    try:
        with urllib.request.urlopen(req, timeout=timeout) as resp:
            return int(resp.status), _json_dict(resp.read())
    except urllib.error.HTTPError as e:
        body, doc = _http_error_parts(e)
        if body and body not in ("（空正文）", "（无正文）"):
            log(f"  hub 说：{body}")
        return int(e.code), doc
    except _BOOT_NET_ERRORS as e:  # 连不上/超时：best-effort（训练永不因网络停摆）
        log(f"  端点连不上（{type(e).__name__}: {e}）")
        return 0, {}


def _queue_work_dir(cfg: dict) -> Path:
    """worker 身份的落点：显式 `work_dir`，否则 `<download_dir>/battle-offline`（与 `course_work_dir` 同源）。"""
    explicit = str(cfg.get("work_dir") or "").strip()
    return Path(explicit).expanduser() if explicit else BOOT.load_deliverable().download_dir(cfg) / "battle-offline"


def worker_id_of(work: Path, log: Callable[[str], None]) -> str:
    """本机 worker 身份：**持久化**在 `<work>/.worker-id`（评审 G1）。

    为什么必须是文件、不是每次现生成：cell 中断/重跑时同一台机器会看到**自己**留下的租约；
    只按「陌生人持有」拒绝就等于被自己挡在门外，白等到 900s 过期（Kaggle 上十几分钟的会话
    预算，这一等就是整个会话）。同一个 `work_dir` 复用同一个 id ⇒ hub 判 `mine` 直接续上。
    """
    p = work / WORKER_ID_NAME
    try:
        old = p.read_text(encoding="utf-8").strip()
    except OSError:
        old = ""
    if old:
        return old
    wid = f"{os.environ.get('HOSTNAME') or 'node'}-{uuid.uuid4().hex[:8]}"
    try:
        work.mkdir(parents=True, exist_ok=True)
        p.write_text(wid + "\n", encoding="utf-8")
        log(f"本机 worker id: {wid}（写在 {p}；重跑本 cell 会复用它）")
    except OSError as e:
        # 写不进去不是致命（下次重生成一个新 id，只是会被自己的旧租约挡一次）。
        log(f"⚠ 写 {p} 失败（{e}）——本次会话的 worker id 不持久（重跑可能被自己的旧租约挡）")
    return wid


def fetch_task_list(
    hub: str,
    token: str,
    log: Callable[[str], None],
    *,
    worker: str = "",
    timeout: float = PING_TIMEOUT,
    probe: dict | None = None,
) -> list[dict] | None:
    """`GET /offline/tasks` → 任务清单；`None` = **hub 不支持 / 不可达**（调用方据此降级）。

    ★M1b / Q3：带 `?worker=` 时清单会把「一拖一」算进去（`busy` / `claimable` 按**这台盘**
    判）——这才是云机该看的那份（不带 = 上界语义，可能把「你这台盘正在跑别的课」漏掉，
    于是选了一门 claim 必吃 409 的课）。

    ★ 2026-11-20：`probe` 非空时写 `probe["error"]` = `"unsupported"`（老 hub 404/405 /
    形状不对）/ `"denied"`（401/403）/ `"unreachable"`（连不上：DNS、超时、5xx）——
    **「配置错」与「网络还没好」必须分开**：旧实现把两者都算成 unsupported，于是开机
    头几秒 DNS 没就绪就把整场会话判死（Kaggle 排队 30h 后 5 秒收工、kernel 继续烧配额）。
    成功时清空。
    """
    url = f"{hub.rstrip('/')}{OFFLINE_TASKS_PATH}"
    if worker:
        url += f"?worker={urllib.parse.quote(worker)}"
    req = urllib.request.Request(url, headers=_headers(token))

    def _mark(kind: str) -> None:
        if probe is not None:
            probe["error"] = kind

    try:
        with urllib.request.urlopen(req, timeout=timeout) as resp:
            doc = _json_dict(resp.read())
    except urllib.error.HTTPError as e:
        if e.code in (401, 403):
            log(f"清单端点被拒 HTTP {e.code} —— HUB_TOKEN 不一致（本次降级到 CFG.course）")
            _mark("denied")
        elif e.code in (404, 405):
            log("hub 没有 /offline/tasks（老 hub）⇒ 降级到 CFG.course（升级 hub 后即可不填 course）")
            _mark("unsupported")
        else:
            log(f"清单端点取失败 HTTP {e.code}：{_http_error_body(e)}")
            _mark("unreachable")
        return None
    except Exception as e:
        log(f"清单端点连不上（{type(e).__name__}: {e}）⇒ 降级到 CFG.course")
        _mark("unreachable")
        return None
    tasks = doc.get("tasks")
    if not isinstance(tasks, list):
        log("清单端点回了意外形状（没有 tasks 列表）⇒ 降级到 CFG.course")
        _mark("unsupported")
        return None
    _mark("")
    log(f"hub 清单：{len(tasks)} 条（hub_version={doc.get('hub_version')}）")
    return [t for t in tasks if isinstance(t, dict)]


def claim_course(
    hub: str,
    token: str,
    course: str,
    worker: str,
    log: Callable[[str], None],
    *,
    takeover: bool = False,
    timeout: float = CLAIM_TIMEOUT,
) -> tuple[str, str]:
    """领一门课的离线租约 → `(lease_token, "")`；没领到 → `("", reason)`。

    ★ 2026-10-03（plan/auto-offline-handoff §3.1a / 二轮评审 P0）：返回值从裸 token 升级为
    `(token, reason)` —— 自动交接下这几类拒绝**必须区别对待**（旧口径「一律照旧跑」会把
    无包 claim 的 409 当成「被别人持有」，于是没有租约就进入 run、干等 30 分钟再整会话
    `SystemExit`，busy 闸/stalled 告警全被绕开）：

      · `pending_export`：hub 已记下导包意向（`pending_export`）、正在等控制台导包（分钟级）⇒ 本拍**不跑**，
        过一会儿再问；
      · `busy`：另一门课正在跑（U2 一拖一，闸在 hub 侧）⇒ 本拍**不跑**，等它 release；
      · `completed`：当前包已跑满（U6）⇒ 本拍**不跑**（重导包后 sha 变会自动解封）；
      · `not_offline`：这门课不在训练中（停课）⇒ 本拍**不跑**；
      · `give_up`：hub 触发导包已到上界 ⇒ **本会话放弃这门课**（三条出路留给人：TPU 重连 /
        手工导入结果包 / 到控制台重导任务包）；
      · `held`（★M1b / P0-4 后半，行为变更）：被别人 **live hold** 占据 ⇒ **本拍不跑，换下一门**
        （旧口径「照旧跑」= 同一份活两处跑；重复的那份由回传首写幂等丢弃）；
      · `bc_course`（2026-11-12）：这是 BC 课程 ⇒ **不领课程租约**（BC 走课程级独占锁 +
        `/jobs/{id}/claim`；先建 hold 反而会挡住自己领 BC job）——本拍不跑；
      · `proto`：对面 hub 嫌本端旧（Q4）⇒ 本拍不跑，刷新 notebook 后重开会话；
      · `no_pack`（404，人管课缺包）/ `net`（连不上）：照旧跑（训练永不因网络停摆；
        缺包由 `PackUnavailableError` 响亮收场）。
    """
    url = (
        f"{hub.rstrip('/')}{OFFLINE_CLAIM_PATH}?proto={OFFLINE_CLAIM_PROTO}"
        f"&course={urllib.parse.quote(course)}"
        f"&worker={urllib.parse.quote(worker)}" + ("&takeover=1" if takeover else "")
    )
    code, doc = BOOT.post_json(url, token, log, timeout=timeout)
    lease = doc.get("lease")
    if code == 200 and isinstance(lease, dict):
        log(f"领到租约（{lease.get('ttl_sec')}s，worker={worker}）")
        return str(lease.get("token") or ""), ""
    if code == 409:
        if doc.get("proto_required"):
            # ★M1b：hub 显式拒旧端（本文件没带 `?proto=`）。正常不会发生（上面已带上），
            # 真的发生了就是「克隆的 notebook 太旧 / 这份文件被改过」⇒ 响亮说清怎么修。
            log(
                f"hub 要求派发协议 v{doc.get('proto_required')}（本会话的客户端是 v"
                f"{OFFLINE_CLAIM_PROTO}）：{doc.get('error') or ''}"
            )
            return "", "proto"
        if doc.get("bc_course"):
            log("这门是 BC 课程：不领课程租约（BC job 走 /jobs/{id}/claim）——本拍不跑")
            return "", "bc_course"
        if doc.get("pending_export"):
            if doc.get("give_up"):
                log(
                    "hub 触发导包已到上界 —— 本会话放弃这门课（三条出路：TPU 重连 / "
                    "手工导入结果包 / 到控制台重导任务包）"
                )
                return "", "give_up"
            log("这门课正在导包（hub 已记下 pending_export，导包约需数分钟）——本拍不跑，稍后再问")
            return "", "pending_export"
        if doc.get("busy"):
            log(f"别的课正在跑（一拖一）：{doc.get('error') or 'busy'}——本拍不跑，稍后再问")
            return "", "busy"
        if doc.get("completed"):
            log("这门课的当前任务包已跑满（等人停课 / 重导包）——本拍不跑")
            return "", "completed"
        if doc.get("not_offline"):
            log("这门课不在训练中（停课 ⇒ 不是自动候选）——本拍不跑")
            return "", "not_offline"
        # ★M4b：旧的 `pinned_online`（人固定在在线）随模式退役 —— hub 不会再发这一档；
        # 万一对面是旧 hub，它会落到下面这条「有主」腿（保守不跑，不双跑）。
        holder = doc.get("holder") or {}
        left = float(holder.get("expires_in") or 0.0)
        # ★M1b / P0-4 后半（行为变更）：`held` 从「照旧跑」改成**本拍不跑，换下一门**。
        # 为什么：hold v2 把「谁在跑」变成**互斥**（不是观测）——别人持着 live hold 时本机
        # 再跑一遍 = 同一份活两处跑（数据损坏级）；hub 侧的 live hold 也不可被顶（不变量 3）。
        # 旧口径「产物照落、回传被判 duplicate 丢弃」只在**没有互斥**的时代成立。
        log(
            f"这门课正被 {holder.get('worker_id') or '?'} 接管（{left:.0f}s 内无进度即自动可接管）"
            "——本拍不跑，换下一门（或等它静默后被本机自动接管）"
        )
        return "", "held"
    if code == 404:
        log("hub 说这门课还没有任务包（人管课：先到控制台「导出任务包」）")
        return "", "no_pack"
    return "", "net"


def heartbeat_loop(
    hub: str,
    token: str,
    course: str,
    lease: str,
    log: Callable[[str], None],
    *,
    interval: float = HEARTBEAT_SEC,
) -> threading.Event:
    """起一个**守护线程**按 `interval` 续租；返回它的 stop event（调用方 `finally` 里 set）。

    为什么必须另起线程：`run_loop_main(argv)` 同步阻塞到整段跑完（本文件里那行调用），
    主线程发不了心跳。心跳失败**只记日志**：租约过期/被接管绝不能让已经在跑的训练停下来
    （plan §1.4-4）。
    """
    done = threading.Event()
    url = (
        f"{hub.rstrip('/')}{OFFLINE_HEARTBEAT_PATH}?course={urllib.parse.quote(course)}"
        f"&lease={urllib.parse.quote(lease)}"
    )

    def _beat() -> None:
        while not done.wait(interval):
            code, doc = BOOT.post_json(url, token, log)
            if code == 200:
                continue
            if code == 409:
                if doc.get("revoked"):
                    # ★M1b / M4b：人强制解除了接管（`/admin/courses?release_hold=1`）——**停止再领**，
                    # 当前段在下一个轮边界收尾并打包（旧 worker 照旧跑完，兼容降级）。
                    # 为什么在此处置事件：心跳线程是唯一知道「接管被强制解除」的地方，而
                    # `run_loop` 的轮边界读的就是这个停止信号（不能杀正在算的那一轮）。
                    log(
                        "⚠ 租约已被撤销（人强制解除了接管）——停止再领本课；"
                        "当前段在下一个轮边界收尾并打包（回传可能被判 duplicate 丢弃）"
                    )
                    done.set()
                    return
                log(
                    f"⚠ 租约失效（{'已过期' if doc.get('expired') else '已被接管'}）"
                    "——继续跑完并打包（回传可能被判 duplicate 丢弃）"
                )
                return
            log(f"心跳失败 HTTP {code}（不影响训练，下一跳再试）")

    threading.Thread(target=_beat, name=f"offline-heartbeat-{course}", daemon=True).start()
    return done


def progress_url(hub: str, course: str, lease: str) -> str:
    """`POST /offline/progress?course=<课>&lease=<token>`（纯函数：形状就是契约）。"""
    return (
        f"{hub.rstrip('/')}{OFFLINE_PROGRESS_PATH}?course={urllib.parse.quote(course)}"
        f"&lease={urllib.parse.quote(lease)}"
    )


def _progress_label(kind: str, *, it: int, done: int, total: int) -> str:
    """打点日志的标签 —— **只进日志**，不上线。

    ★ 2026-10-25（用户口径）：「自主云机不管 pull/push，rollout/ppo/eval 的输出日志应该一致，
    仅仅网络传输模块各自不同」。所以这里**不再自己拼措辞**，直接转 `common.progress_text`
    —— 与 push 腿（云机 supervisor / hub 侧）逐字同一份实现，唯一差别是这里没有 `seq`
    （那是 push 腿 outbox 的游标，属于传输面）。
    """
    try:
        # 延迟 import：本模块是 **standalone 引导文件**（notebook 逐文件从 raw 拉），顶层不能
        # 假手 `common.*`；而 `run_one_course` 真正跑起来的形态里 `code.zip` 带了 `common/`。
        from common.progress_text import progress_text
    except ImportError:  # 引导形态：没有 common 包 ⇒ 退回最小标签（日志面，不影响判据）
        return str(kind or "ping")
    return progress_text(
        kind=str(kind or ""), it=int(it), done=int(done), total=int(total)
    )


def _should_log_progress(
    shown: tuple[str, int, int, int] | None, *, kind: str, it: int, done: int, total: int
) -> bool:
    """这条进度事件要不要打日志行（`common.progress_text.should_log_progress` 的引导形态）。

    与 `_progress_label` 同一套**延迟 + 兜底** import：本文件是 standalone 引导（notebook
    逐文件从 raw 拉，`common/` 要到 `code.zip` 解开后才在 `sys.path` 上）。引导形态里读不到
    那份判据 ⇒ **恒打**（宁可多说一句，也不能把进度行吞光）。
    """
    try:
        from common.progress_text import should_log_progress
    except ImportError:
        return True
    try:
        return bool(
            should_log_progress(shown, kind=str(kind or ""), it=int(it), done=int(done), total=int(total))
        )
    except (TypeError, ValueError):
        # **跨版本**边界（真存在）：引导形态解开的 `code.zip` 可能是**老快照**，那里的
        # `should_log_progress` 签名不同 ⇒ `TypeError`。那确实是「这份判据用不了」，与
        # 「我们自己读错了」不同 —— 后者（`AttributeError` / `KeyError`）现在会穿出去。
        return True


def _iter_log_due(state: dict, kind: str, now: float, it: int = 0) -> bool:
    """`iter`（采集局）那族的**日志行**节流：一轮只在该轮跑超过 `ITER_LOG_MIN_SEC` 后才开口。

    为什么不并进 `_should_log_progress`：那份判据是**纯函数**（`(prev, kind, it, done, total)`），
    没有时钟也不该有时钟（hub / push / pull 三条腿共用同一份）。时间窗只有打点层有 —— 所以
    「25% 一桶」照旧决定**要不要**，这一层只决定「这一轮先别打」。

    一轮的**第一条**恒不打（它必然是 `1/94 局`：没有信息量，最终数在轮末那行）；换轮即重置窗口
    ⇒ 3s 的一轮 0 行，跑了一分钟以上的一轮每分钟 1 行（长了仍然看得见活着）。
    """
    if str(kind or "") != "iter":
        return True
    if int(it) != int(state.get("iter_it", 0)):
        state["iter_it"] = int(it)
        state["iter_shown_at"] = now
        return False
    if (now - float(state.get("iter_shown_at", float("-inf")))) < ITER_LOG_MIN_SEC:
        return False
    state["iter_shown_at"] = now
    return True


def _reclaim_lease(
    hub: str, token: str, course: str, work: Path, log: Callable[[str], None]
) -> str:
    """打点收到 409（`expired`/`taken`）后**重新领一次租约** → 新 lease（拿不到 ⇒ 空串）。

    为什么需要（2026-10-16，评审 F1 / plan §4.2-2）：旧口径是「整段哑」——进度停在最后一条
    成功打点（现场「进度停在 it125」的直接成因之一），而 409 往往只是租约 TTL 到期 / 别的盘
    抢了一次；同一台机重新 claim 自己的课是允许的（hub 侧 `mine` 优先），拿不到就只记一行。

    任何意外都**不得影响训练**（观测腿纪律）：异常 → 空串。`worker_id_of` 读的就是 claim 时
    写下的 `<work>/.worker-id`（同一次会话内不变）。
    """
    try:
        lease, why = (BOOT.claim_course or claim_course)(
            hub, token, course, (BOOT.worker_id_of or worker_id_of)(work, log), log
        )
    except Exception as e:
        log(f"[打点] 重新领租约异常（忽略）：{type(e).__name__}: {e}")
        return ""
    if not lease:
        log(f"[打点] 重新领租约没成功（{why or '未知原因'}）——本段继续跑完并打包")
    return str(lease or "")



# ═══ part 8/12: 08_progress — 打点：install_progress_pinger / install_local_progress_sink / 交还租约 ═══
class PingerSpec(NamedTuple):
    """`install_progress_pinger` 的旋钮袋（P0-3：10 参 → 一个对象）。"""

    hub: str
    token: str
    course: str
    lease: str
    log: Callable[[str], None]
    interval: float = PROGRESS_MIN_INTERVAL_SEC
    timeout: float = PROGRESS_TIMEOUT_SEC
    post: Callable[..., tuple[int, dict]] | None = None
    reclaim: Callable[[], str] | None = None
    clock: Callable[[], float] | None = None


#: 打点层的可变状态（`Any` 值的 dict；别名让四个 helper 共用同一处注解）。
_PingState = dict[str, Any]


def _ping_log_event(
    state: _PingState,
    kind: str,
    it: int,
    done: int,
    total: int,
    now: float,
    log: Callable[[str], None],
) -> None:
    """完成事件的**日志行**（与发报解耦，先过两条腿共用的节流）。"""
    # 轮边界「本轮开始」只上发报、不单独打日志行（每轮一条、与 PPO/eval 阶段头重复，
    # 属刷屏；hub 活性不受影响——发报照常走）。
    if str(kind or "") != "round-start" and _should_log_progress(
        state.get("shown"),
        kind=str(kind or ""),
        it=int(it),
        done=int(done),
        total=int(total),
    ) and _iter_log_due(state, str(kind or ""), now, int(it)):
        state["shown"] = (str(kind or ""), int(it), int(done), int(total))
        log(_progress_label(kind, it=int(it), done=int(done), total=int(total)))



class Ping409Ask(NamedTuple):
    """`_ping_handle_409` 的旋钮袋（P0-3：8 参 → 一个对象）。

    失效面：`hub`/`course`/`token` 三个身份位相邻——互换后进度打到别的 hub 或别的课；
    `reclaim` 与 `log` 互换让回调进日志、日志进重领。
    """

    state: _PingState
    doc: dict
    hub: str
    course: str
    token: str
    reclaim: Callable[[], str] | None
    log: Callable[[str], None]
    url: str

def _ping_handle_409(spec: Ping409Ask) -> str:
    """409 分流（expired/taken 可重领；revoked 是人的意志）；返回（可能换过的）URL。"""

    state, doc = spec.state, spec.doc
    hub, course = spec.hub, spec.course
    reclaim, log, url = spec.reclaim, spec.log, spec.url
    why = "revoked" if doc.get("revoked") else ("expired" if doc.get("expired") else "taken")
    holder = doc.get("holder") if isinstance(doc.get("holder"), dict) else {}
    # `expired`/`taken` 可以**重建会话**（plan §4.2-2）：重新 claim 拿到新 lease 再报进度；
    # `revoked` 是人的意志，保持不动。
    if why in ("expired", "taken") and reclaim is not None:
        fresh = ""
        try:
            fresh = str(reclaim() or "")
        except Exception as e:  # 重新领租约的任何意外都不得影响训练
            log(f"[打点] 重新领租约异常（忽略）：{type(e).__name__}: {e}")
        if fresh:
            url = progress_url(hub, course, fresh)
            state["fails"] = 0
            state["cool"] = 0.0
            state["level"] = 0
            log(f"[打点] {why} ⇒ 已重新领到租约——恢复报进度")
            return url
    state["dead"] = why
    state["outcome"] = why
    log(
        {
            "revoked": "⚠ 打点被拒：租约已被撤销（人强制解除了接管）——"
            "本段跑完即打包，本会话不再领这一课",
            "expired": "⚠ 打点被拒：租约已过期（重新领租约没成功）——本段继续跑完并打包"
            "（回传可能被判 duplicate 丢弃）",
        }.get(
            why,
            f"⚠ 打点被拒：租约已被 {(holder or {}).get('worker_id') or '别人'} 接管——"
            "本段继续跑完并打包（回传可能被判 duplicate 丢弃）",
        )
    )
    return url


def _ping_handle_ok(state: _PingState, log: Callable[[str], None]) -> None:
    """200：清失败读数与降频档，本段结局复位（不再 unreachable）。"""
    if int(state["fails"]):
        log(f"[打点] 恢复发报（连丢 {state['fails']} 拍之后）")
    state["fails"] = 0
    state["cool"] = 0.0
    state["level"] = 0
    state["outcome"] = ""  # 复活：本段结局不再是 unreachable


def _ping_handle_failure(
    state: _PingState,
    code: int,
    event: tuple[str, int, int, int],
    *,
    force: bool,
    now: float,
    log: Callable[[str], None],
) -> None:
    """连不上 / 5xx / 404：计失败，连丢到上限改降频窗（不永久哑）。"""
    kind, it, done, total = event
    state["fails"] = int(state["fails"]) + 1
    if int(state["fails"]) >= PROGRESS_FAIL_LIMIT:
        level = min(int(state["level"]), len(PROGRESS_COOLDOWN_SEC) - 1)
        cool = float(PROGRESS_COOLDOWN_SEC[level])
        state["level"] = int(state["level"]) + 1
        state["cool"] = now + cool
        # `fails` **不清零**：它是「这一阵子连丢了几拍」的连续读数，下一个成功才复位
        # （所以恢复那一行能说出「连丢了多少拍」，且再进降频时会升到下一档）。
        state["outcome"] = "unreachable"
        log(
            f"⚠ 打点连丢 {state['fails']} 拍没成功（HTTP {code or '连不上'}）——"
            f"降频：{cool:.0f}s 后再试（不再永久停）；训练继续"
        )
    elif force:
        log(
            f"[打点] {_progress_label(kind, it=int(it), done=int(done), total=int(total))} "
            f"没成功（HTTP {code or '连不上'}）——下一拍再试"
        )


def install_progress_pinger(spec: PingerSpec) -> Callable[[], str]:
    """把**打点层**挂进 `sys.modules[PROGRESS_HOOK_NAME]` → 返回 `detach()`（撤销注册）。

    ★M3 / Q2 / F3：打点是「**完成事件**驱动的观测」，不是定时任务。快照侧
    （`remote/plan_run.py` 的轮边界、`worker/iter_rollout.py` 的每 N 局完）通过
    `common/progress_hook.report(...)` 上报事实；这里做三件事——**时间节流**（每
    `interval` 秒最多一句）、POST、409 分流。

    **绝不另起线程**：定时线程正是「心跳活、进度死」的成因（§68）——`heartbeat_loop` 那条
    守护线程只续 TTL（那是租约的账），而 hold 的活性要的是「活干到哪了」，只能挂在真的干完
    一点活的那一刻上。

    返回的 `detach()` 撤销注册，并给出**本段的租约结局**（空串 = 一切正常）：

      · `"revoked"`（409）：租约被撤销（人强制解除了接管）⇒ 调用方**别再领这一课**
        （当前段照常跑完并打包）；
      · `"expired"` / `"taken"`（409）：租约过期 / 已被别人接管 ⇒ 跑完当前段并打包，停打点
        （继续 ping 只会每 `interval` 秒刷一行 409）；
      · `"unreachable"`：连丢 `PROGRESS_FAIL_LIMIT` 拍发不出去 ⇒ **降频**（240s → 480s → 900s，
        下一拍成功即复位）；段末结局仍是 `unreachable` 只表示「最后一次尝试没成」。

    `reclaim`（评审 F1 / plan §4.2-2）：409 的 `expired`/`taken` 时重新领一次租约（返回新 lease，
    拿不到给空串）⇒ 拿到就换 URL 继续报进度（旧口径是整段哑）。`revoked` 不适用（人的意志）。

    打点的任何失败都**不影响训练**（观测腿，与心跳同一条纪律）；`post` 是测试注入点。
    """
    # 旧签名 10 参 → 一个 spec（P0-3）；下面一次展开，函数体逐字不动。
    hub, token, course, lease = spec.hub, spec.token, spec.course, spec.lease
    log, interval, timeout = spec.log, spec.interval, spec.timeout
    post, reclaim, clock = spec.post, spec.reclaim, spec.clock
    post_fn = post or BOOT.post_json
    now_fn = clock or time.monotonic
    url = progress_url(hub, course, lease)
    state: _PingState = {
        # `-inf` 而不是 `0.0`：首拍必须恒发，而 `now - 0.0 < interval` 只在
        # `now`(=time.monotonic()) **大于 interval** 时才成立 —— monotonic 的起点是
        # **系统启动**（Windows 尤其），所以「开机不到 1 小时」的机器上首拍会被
        # 当成「刚发过」而吃掉（2026-10-20 实测 monotonic=3167s < interval=3600s
        # ⇒ 打点首句静默丢失、`test_progress_ping_lands_on_the_wire_once_per_window`
        # 红；同一份代码在开机 >1h 的机器上绿 ⇒ 忽红忽绿的唯一成因）。
        # `-inf` 让 `now - at = +inf` 恒大于任何 interval，语义与上面那句注释对齐。
        "at": float("-inf"),
        "fails": 0,
        "dead": "",
        "outcome": "",
        "cool": 0.0,
        "level": 0,
        #: 上一条**打过日志**的进度四元组 `(kind, it, done, total)`（节流口径见
        #: `common.progress_text.should_log_progress`：25% 一桶 + 换阶段/换轮 + 完成 + retry）。
        #: 2026-10-27 用户口径：`采集局 9/46 → 10/46 → …` 每局一行把网页日志面板撑爆。
        "shown": None,
        #: `iter` 那族上一次**打日志**的时刻（monotonic）；换轮时重置 —— 见 `_iter_log_due`。
        "iter_shown_at": float("-inf"),
        #: `iter` 那族上一次打日志时的轮号（换轮 ⇒ 重置窗口、且该轮第一条不打）。
        "iter_it": 0,
    }

    def _ping(
        kind: str = "", *, it: int = 0, done: int = 0, total: int = 0, force: bool = False
    ) -> bool:
        """一个完成事件 → 打点（时间节流；True = 这一拍真发出去了）。**永不抛**。

        ★ 2026-10-16（评审 F1 / plan §2.2-2）：连不上**不再永久哑**——连丢 `PROGRESS_FAIL_LIMIT`
        拍改进**降频窗**（240s → 480s → 900s 封顶），窗过自动再试；**下一个成功就把计数与
        结局都复位**（本段不再是 `unreachable`）。只有 `revoked`（人强制解除）真停。
        为什么：现场「抖动盖住 ~1 分钟就打死打点」⇒ hub 900s 后判 hold stale ⇒ 权重到了也不推
        活动起点；而打点是**观测腿**，停它的代价（几条日志）远小于静默冻结进度的代价。
        """
        nonlocal url
        if state["dead"]:
            # 只有 409 一族会走到这里（`revoked` = 人的意志；`expired`/`taken` 且重新领租约
            # 拿不到）——**连不上的「降频」不算死**，它走下面的 `cool` 窗。
            return False
        now = now_fn()
        # ★ 2026-10-25（用户口径：pull / push 的 rollout/ppo/eval **日志**必须一致，只有传输不同）：
        #   **日志行与发报解耦**。发报要节流（POST 有成本），日志不需要 —— 同一个事件在 pull 腿上
        #   因为节流窗而不打，就等于「同一件事在两条腿上长什么样不一样」。所以：每次事件先打一行
        #   （内容没变不打，防刷屏），节流只管「发不发出去」。
        # 日志行**先节流再打**（2026-10-27）：`should_log_progress` 是两条腿 + hub 共用的
        # 那一份判据（25% 一桶 / 换阶段 / 完成 / retry），发报不受它影响（下面照常走）。
        # 走 `_should_log_progress`（延迟 import + 兜底）：`_ping` 承诺**永不抛**，而本文件
        # 在引导形态下没有 `common/` ⇒ 裸 import 会让第一条进度事件就炸掉打点。
        _ping_log_event(state, kind, it, done, total, now, log)
        if not force and float(state["cool"]) > now:
            return False  # 降频窗内（不是死；到点自己回来）
        # `at` 从 0 起 ⇒ **首拍恒发**（段开工那一句不会被时间窗吃掉）。
        if not force and (now - float(state["at"])) < float(interval):
            return False
        state["at"] = now
        code, doc = post_fn(url, token, log, timeout=timeout)
        if code == 200:
            _ping_handle_ok(state, log)
            return True
        if code == 409:
            url = _ping_handle_409(Ping409Ask(
                state=state,
                doc=doc,
                hub=hub,
                course=course,
                token=token,
                reclaim=reclaim,
                log=log,
                url=url,
            ))
            return False
        # 连不上（0）/ 5xx / 404：下一拍再试；连丢 PROGRESS_FAIL_LIMIT 拍 ⇒ **降频**（不永久哑）。
        _ping_handle_failure(
            state,
            code,
            (kind, it, done, total),
            force=force,
            now=now,
            log=log,
        )
        return False

    # 写模块命名空间而不是 `mod.note_progress = …`：后者在 mypy 眼里是「Module 没有这个
    # 属性」（契约是**运行时**的，见 `common/progress_hook.py`），而 ruff 不许为它加 setattr。
    mod = types.ModuleType(PROGRESS_HOOK_NAME)
    mod.__dict__["note_progress"] = _ping
    prev = sys.modules.get(PROGRESS_HOOK_NAME)
    sys.modules[PROGRESS_HOOK_NAME] = mod
    log(
        f"轮内打点就绪（{url.split('?')[0]}；每 {interval:.0f}s 最多一句，"
        "完成事件驱动 —— 不另起线程）"
    )

    def detach() -> str:
        """撤销注册（还原上一个注册者，若有）→ 本段的租约结局（空串 = 正常）。"""
        if sys.modules.get(PROGRESS_HOOK_NAME) is mod:
            if prev is not None:
                sys.modules[PROGRESS_HOOK_NAME] = prev
            else:
                sys.modules.pop(PROGRESS_HOOK_NAME, None)
        return str(state["outcome"])

    return detach


def install_local_progress_sink(
    path: str | Path,
    log: Callable[[str], None],
    *,
    clock: Callable[[], float] | None = None,
) -> Callable[[], str]:
    """push 腿的**本地**打点层：进度落 `<outbox>/progress.json`，等 hub 来拉。

    与 `install_progress_pinger` **同一契约**（`common.progress_hook` 的
    `note_progress(kind, it=, done=, total=, force=)`）——快照侧的上报口两边共用一份，
    所以 `plan_run` / `iter_rollout` 不需要知道自己在哪条腿上。

    两个刻意不跟 HTTP 腿一样的地方：

      * **不节流**：写几百字节的原子覆盖比一次小 POST 便宜几个数量级，节流只会让 hub
        看到更慢的进度（而 hold 活性只看进度）；
      * **不重领租约**：push 腿的租约由 hub 的派发器持有与续期，worker 侧根本没有 claim 面。

    `seq` 单调递增且**跨进程重启续上**（先读旧文件）：hub 用 `?since=N` 拉增量，重启把
    seq 冲回 1 会让它永久错过那几拍。返回 `detach()`（push 腿没有「租约结局」，恒空串）。
    """
    p = Path(path)
    now_fn = clock or time.time
    state: _PingState = {"seq": 0}
    try:
        prev_doc = json.loads(p.read_text(encoding="utf-8"))
        if isinstance(prev_doc, dict) and isinstance(prev_doc.get("seq"), int):
            state["seq"] = int(prev_doc["seq"])
    except (OSError, ValueError):
        pass

    def _note(
        kind: str = "", *, it: int = 0, done: int = 0, total: int = 0, force: bool = False
    ) -> bool:
        state["seq"] = int(state["seq"]) + 1
        doc = {
            "seq": int(state["seq"]),
            "at": float(now_fn()),
            "kind": str(kind or ""),
            "it": int(it),
            "done": int(done),
            "total": int(total),
        }
        tmp = p.with_name(p.name + ".tmp")
        try:
            p.parent.mkdir(parents=True, exist_ok=True)
            tmp.write_text(json.dumps(doc, ensure_ascii=False), encoding="utf-8")
            os.replace(tmp, p)
        except OSError as e:
            log(f"[打点] 本地进度写失败（{type(e).__name__}: {e}）——训练继续")
            return False
        return True

    mod = types.ModuleType(PROGRESS_HOOK_NAME)
    mod.__dict__["note_progress"] = _note
    prev = sys.modules.get(PROGRESS_HOOK_NAME)
    sys.modules[PROGRESS_HOOK_NAME] = mod
    log(f"轮内打点就绪（本地 {p}；hub 按 `{OFFLINE_PROGRESS_PATH}` 的读面来拉）")

    def detach() -> str:
        if sys.modules.get(PROGRESS_HOOK_NAME) is mod:
            if prev is not None:
                sys.modules[PROGRESS_HOOK_NAME] = prev
            else:
                sys.modules.pop(PROGRESS_HOOK_NAME, None)
        return ""

    return detach


def release_course(
    hub: str, token: str, course: str, lease: str, log: Callable[[str], None], *, timeout: float = PING_TIMEOUT
) -> None:
    """交还租约（best-effort；失败只记一行——这一课已经跑完了）。"""
    if not lease:
        return
    url = (
        f"{hub.rstrip('/')}{OFFLINE_RELEASE_PATH}?course={urllib.parse.quote(course)}"
        f"&lease={urllib.parse.quote(lease)}"
    )
    code, doc = BOOT.post_json(url, token, log, timeout=timeout)
    if code == 200:
        log("租约已交还")
    elif code == 409:
        log(f"租约没交还成功（{doc.get('error') or '不是当前持有人'}）——不影响本课成果")



# ═══ part 9/12: 09_session — 会话面：课程解析 / 终局判据 / 显式租约与 kind / session_multi ═══
def _pick_eligible(
    t: dict,
    skip: set[str] | None,
    served: dict[str, str] | None,
    log: Callable[[str], None],
) -> bool:
    """两路共用的过滤：`skip` / 本会话已跑过的包（同 sha）。"""
    course = str(t.get("course") or "")
    if not course:
        return False
    if skip and course in skip:
        # 两种原因共用一个名单（★M3 起）：hub 触发导包到上界【本会话放弃】与
        # 租约被撤销（打点 409）【本会话不再领】——两种都要人处理后才再领。
        log(f"跳过 {course}：本会话不再领它（导包到上界 / 租约被撤销；人处理后才再领）")
        return False
    pack_doc = t.get("pack")
    sha = str(pack_doc.get("sha256") or "") if isinstance(pack_doc, dict) else ""
    if sha and served is not None and served.get(course) == sha:
        log(f"跳过 {course}：本会话已跑过这份包（sha12={sha[:12]}）——包换了新段才会再领")
        return False
    return True


def _as_pick(t: dict) -> dict:
    pack_doc = t.get("pack")
    sha = str(pack_doc.get("sha256") or "") if isinstance(pack_doc, dict) else ""
    return {
        "course": str(t.get("course") or ""),
        "pack_sha256": sha,
        "kind": str(t.get("kind") or "rl"),
    }


def _claimable_picks(
    tasks: list[dict],
    skip: set[str] | None,
    served: dict[str, str] | None,
    log: Callable[[str], None],
) -> list[dict]:
    """可领行 → picks（`pending_export` 软态排最后）。空表 = 本拍没有可领的课。"""
    claimable_rows = [t for t in tasks if t.get("claimable") and _pick_eligible(t, skip, served, log)]
    # ★M3：**导包软态（`pending_export`）排到最后**——`pending_export` 不占闸（Q1），所以行
    # 照样 `claimable`，但它的 claim 必然 409（包还没造出来）：排后面 = 先把能跑的挑完，
    # `_run_batch` 走到它时记一笔 blocker 就换下一门（不让一次注定失败的 claim 排在队首）。
    ready = [_as_pick(t) for t in claimable_rows if not t.get("pending_export")]
    exporting = [_as_pick(t) for t in claimable_rows if t.get("pending_export")]
    picked = ready + exporting
    if picked:
        log("清单里可领：" + "、".join(f"{p['course']}" for p in picked))
        if exporting:
            log(
                "其中 "
                + "、".join(f"{p['course']}" for p in exporting)
                + " 正在导包（pending_export，软态不占闸）——排在最后：本拍多半领不到，"
                "领到就触发交接"
            )
    return picked


def _blocked_rows(
    tasks: list[dict],
    worker: str,
    skip: set[str] | None,
    served: dict[str, str] | None,
    log: Callable[[str], None],
) -> list[dict]:
    """被**别人**有效持有、且不是已跑过/skip 的行——P1-9 的 `blocked` 读数。"""
    return [
        {
            "course": str(t.get("course") or ""),
            "holder": _holder_id(t),
            "expires_in": _holder_left(t),
        }
        for t in tasks
        if _holder_id(t) and _holder_id(t) != worker and _pick_eligible(t, skip, served, log)
    ]


def _log_wait_rows(tasks: list[dict], log: Callable[[str], None]) -> None:
    """不可领的原因逐行报出（空队列从此自解释）。"""
    wait_rows = [t for t in tasks if not t.get("claimable")]
    if wait_rows:
        log("不可领：" + "、".join(f"{_blocked_note(t)}" for t in wait_rows))



class CoursesAsk(NamedTuple):
    """`resolve_courses` 的旋钮袋（P0-3：8 参 → 一个对象）。

    失效面：`served` 与 `probe` 相邻（已跑的课 vs 探活读数）——互换后清单去重读成
    「不可达」；`skip` 与 `holds` 互换让「本会话放弃的课」变成租约表。
    """

    cfg: dict
    creds: dict
    log: Callable[[str], None]
    served: dict[str, str] | None = None
    probe: dict | None = None
    skip: set[str] | None = None
    worker: str = ""
    holds: dict | None = None

def resolve_courses(spec: CoursesAsk) -> tuple[list[dict], list[dict], list[dict]]:
    """本次要跑的课 → `([{"course", "pack_sha256", "kind"}], blocked, manifest)`。

    `picks` = 要跑的课；`kind` 区分 `rl` / `bc`（云机据它选 claim 课程还是 drain BC job）。
    **空 + `blocked` 也空 = 队列真的空**（正常的没事干）。
    `manifest` = hub 的**原始清单行**（每个 dict 带 `state`/`claimable`/`pack`/`holder`…）——
    `picks`/`blocked` 都丢掉了 `state`，而 `_run_auto` 的终态收工判据要它（`all_terminal`）。
    非 hub 路（`CFG.course` 点名）没有清单 ⇒ 给空表（`all_terminal([]) is False`，不误触发）。
    ★P1-9（R3-g，五轮 P1-E）：`blocked` = 「**有活、但被非自己的有效租约持有**」的行
    （`{course, holder, expires_in}`）——「空队列」与「还得等一会儿」从此在**预算**上分开：
    调用方对 `blocked` 退避再问且**不占 `idle_wait_sec`**（否则排 TTL 的十几分钟会被当成空转、
    会话提前收工）。与 `_run_batch` 的 `leases["blockers"]`（`tasks` 非空时的交接中间态）
    **同名不同物**，别接错线。`picks` 非空时它恒为空表。

    `CFG.course` 非空 ⇒ 老行为（顺序/校验一字不改），`pack_sha256` 空。
    空 ⇒ 向 hub 问清单，**一层选择**（★M4b：课程无模式 ⇒「离线课」与「在线课」不再可区分，
    旧口径的「离线优先、没有就抢第一个在训在线课」两条腿塌成一条：no-hold 的课一律可领）：

      ① `claimable` 的行整批取（含无包课：它的 claim 会触发导包、回来 409 `pending_export`）；
      ② `pending_export` 的排最后（软态不占闸，但 claim 必然 409 ⇒ 别让注定失败的 claim 排队首）；
      ③ 都没有、而某几行是**自己的**租约 ⇒ 照领（claim 续上，不必等 900s 过期）。

    共用同一套过滤：本会话已跑过的包（防自激：同一份包跑两次 = `run_id` 相同 ⇒ 回传全判
    duplicate ⇒ 看起来在跑、实际零产出）与 `skip`（本会话已放弃的课）。
    `probe` 是调用方持有的小字典（`{"unsupported": True}`）：老 hub 只探测**一次**，
    之后不再每轮刷一个必然失败的端点。`holds` 同形（`{"mine": [课…]}`）：★M5 的 BC
    前置闸读它（「本盘还带着课程 hold 吗」——Q5 的 hold×BC 互斥）。
    """

    cfg, creds, log = spec.cfg, spec.creds, spec.log
    served, probe = spec.served, spec.probe
    skip, worker, holds = spec.skip, spec.worker, spec.holds
    explicit = BOOT.load_deliverable().requested_courses(cfg)
    if explicit:
        # 点名腿先按 RL 算；`run()` 会用 `_explicit_kinds` 查一次清单覆盖它。
        return [{"course": c, "pack_sha256": "", "kind": "rl"} for c in explicit], [], []
    if probe is not None and probe.get("unsupported"):
        raise SystemExit(_no_courses_msg("hub 没有 /offline/tasks（本会话已探过）"))
    hubs = (BOOT.hub_candidates or hub_candidates)(cfg, creds)
    if not hubs:
        raise SystemExit(
            _no_courses_msg("没有可用的 hub 地址（HUB_URL / CFG.hub_url / HUB_IP 都没配）")
        )
    # 逐个试（Secrets 里的 `HUB_URL` 排第一，见 `hub_candidates`）：`CFG.hub_url` 是存 notebook
    # 时的字面量，可能早已随隧道换域名死掉；一个候选不通不代表另一个不通。
    tasks: list[dict] | None = None
    for hub in hubs:
        tasks = (BOOT.fetch_task_list or fetch_task_list)(
            hub, str(creds.get("HUB_TOKEN") or ""), log, worker=worker, probe=probe
        )
        if tasks is not None:
            break
    err = str((probe or {}).get("error") or "") if tasks is None else ""
    if probe is not None:
        # `unreachable` 是**网络态**（连不上：DNS 未就绪 / 隧道或 hub 刚重启），不是配置错误：
        # 交回空表，由 `_run_auto` 按 `hub_wait_sec` 等它回来。旧行为：第一次失败就
        # SystemExit ⇒ 开机头几秒一次 DNS 抖动判死整场会话（2026-11-20 两次事故）。
        # 成功时显式清掉：上一拍的黑障状态不能拖进下一拍。
        probe["unreachable"] = err == "unreachable"
    if tasks is None:
        if err == "unreachable" and probe is not None:
            return [], [], []
        if probe is not None:
            probe["unsupported"] = True
        raise SystemExit(_no_courses_msg(_TASKS_ERR_TEXT.get(err, "hub 不支持任务清单")))

    if holds is not None:
        # ★M5：先回填「本盘自己还持着哪些课」——**不管下面走哪一支**（可领的行会早退），
        # 也不管它是否 `_eligible`：被 skip 掉的自持课也要算（那时本盘确实还挂着 hold，
        # 不该去领 BC）。Q5 的 BC 前置闸读 `holds["mine"]`。
        holds["mine"] = [
            str(t.get("course") or "") for t in tasks if worker and _holder_id(t) == worker
        ]

    picked = _claimable_picks(tasks, skip, served, log)
    if picked:
        return picked, [], tasks
    # ★ 2026-10-04 现场（Kaggle「清单 3 条 ⇒ 队列为空」，用户：「colab 已停机、也切过模式，
    #   为什么还持有租约？」）：租约只在**显式 release / 900s TTL 到期 / 接管静默超阈被判 stale**
    #   时消失。⚠ 2026-10-21 更正：**hub 重启不会让租约消失**——盘上的 hold 照读，而且恢复宽限
    #   （`HOLD_RESTORE_GRACE_SEC`）还会把它抬回 `now-300`（plan/offline-deliver-stall §2.3）。
    #   而**清单行的 `claimable` 把任何持有者（包括自己）一律排除**，这一档到不了现场 ⇒
    #   自己把自己锁到 TTL 过期（Kaggle 十几分钟的会话就废在这一等上）。
    #   这里补上：没有可领的课、而某几行是**我自己**的租约 ⇒ 照领（claim 会续上）。
    mine = [t for t in tasks if worker and _holder_id(t) == worker and _pick_eligible(t, skip, served, log)]
    if mine:
        log(
            "续领自己未交还的租约："
            + "、".join(str(t.get("course") or "") for t in mine)
            + "（hub 判 mine ⇒ claim 直接续上，不必等 900s 过期）"
        )
        return [_as_pick(t) for t in mine], [], tasks
    # busy 的行**照收**：claim 会回 409 `busy`，调用方按「中间态不占 idle 预算」等到
    # 别的课跑完（比「空队列」更准确）。★P1-9（R3-g）：被**别人**的有效租约持有的行——带回
    # 给调用方（退避再问、不占 idle 预算）。
    blocked = _blocked_rows(tasks, worker, skip, served, log)
    # ★ 2026-10-04 现场（Kaggle：「hub 清单：3 条」接着「队列为空」，看不出为什么）：
    #   不可领的原因**就在 hub 行的 `state`/`reason`/`holder` 里**（not_offline=停课 /
    #   held=有主 / completed=本段跑满 / busy / 无任务包 / 包过期），不打印就等于把排查
    #   推给人工去 curl `/offline/tasks`。这里逐行报出——空队列从此自解释。
    _log_wait_rows(tasks, log)
    return [], blocked, tasks


def _holder_id(t: dict) -> str:
    """这行被**谁**持有（`holder` 形状不对/无主 ⇒ 空串）：判「自己的租约」与打日志用。"""
    holder = t.get("holder")
    return str(holder.get("worker_id") or "") if isinstance(holder, dict) else ""


def _holder_left(t: dict) -> float:
    """这行持有者的剩余租约秒数（无 holder / 形状不对 ⇒ 0.0）——P1-9 的 `blocked` 带它。"""
    holder = t.get("holder")
    left = holder.get("expires_in") if isinstance(holder, dict) else None
    return float(left) if isinstance(left, (int, float)) else 0.0


def _blocked_note(t: dict) -> str:
    """一行说清「这行课为什么不可领/不可抢」（纯函数；日志用）：`课[state；reason；…]`。

    为什么单独成函数：空队列的排查线索全在这里——`state`（hub 的读面判据）与 `reason`
    （not_offline / held:<worker> / completed / busy）是 hub 侧的直接事实，缺包/过期包是
    盘上事实；把这些丢掉，云机日志就只剩一句「队列为空」（2026-10-04 Kaggle 现场）。
    ★ 被持有的行还报**剩余 TTL**（`holder.expires_in`）：用户 2026-10-04 的追问正是
    「为什么还持有租约、还要等多久」——这个数字就是答案（切模式/停课都不会清租约）。
    """
    bits = [str(t.get("state") or "?")]
    reason = str(t.get("reason") or "")
    if reason:
        bits.append(reason)
    holder = t.get("holder")
    if isinstance(holder, dict):
        left = holder.get("expires_in")
        if isinstance(left, (int, float)):
            bits.append(f"持有 {_holder_id(t) or '?'}（{float(left):.0f}s 后过期）")
        if holder.get("stale") is True:
            # ★P1-4：死盘（静默超阈）可直接接管——这句必须在日志里，否则人以为要等 TTL。
            bits.append(f"持有者已静默 {float(holder.get('silent_sec') or 0.0):.0f}s（可直接接管）")
    if not t.get("pack"):
        bits.append("无任务包（等控制台导出）")
    stale = str(t.get("stale_reason") or "")
    if stale:
        bits.append(f"包过期:{stale}")
    return f"{t.get('course')}[{'；'.join(bits)}]"


#: 「只有人介入才能复活」的清单态（`_run_auto` 的终态窗口用它）：
#: `completed` = 本段跑满（等人重导包 / 停课；`hub/queue_offline.py` 的 `TASK_STATE_COMPLETED`）·
#: `not_offline` = 人把课固定在离线之外（`pinned_online`）。
#: ⚠ **停课（删开课标记）不在清单里**（hub 六轮 F3 之后：标记一删即不列，只有 `?include=all` 才附带），
#: 而云机的 `fetch_task_list` 不带 `include=all` ⇒ 这一档实际对应的是 `pinned_online` 行。
TERMINAL_STATES = frozenset({"completed", "not_offline"})


def all_terminal(rows: list[dict], served: dict[str, str] | None = None) -> bool:
    """清单非空 ∧ 每一行都「不会再自己变好」⇒ 等待没有意义（除非人去重导包 / 停课 / 开新课）。

    两档算「不会自己变好」（判据是**整张清单**，不是 `resolve_courses` 的 picks）：

      ① `state` ∈ `TERMINAL_STATES`；
      ② **本会话已跑过这份包**（`served[course] == 行上 pack.sha256`）——`resolve_courses` 的
         `_eligible` 会把它永远过滤掉（防自激：同 sha 再跑一遍 = 回传全判 duplicate），
         包不换新段就再也领不到，效果与终态等同。
         ★ 2026-10-07 现场：`x21-psh-b` 正是这一档（它没进「不可领/不可抢」日志 ⇒ 它是
         `claimable` 行，只被 served 挡下）⇒ **只判 ① 会漏掉现场**。

    `rows` 传**原始 hub 清单**（`resolve_courses` 的第三个返回值）：`picks`/`blocked` 都不带 `state`。
    """
    if not rows:
        return False
    for t in rows:
        if str(t.get("state") or "") in TERMINAL_STATES:
            continue
        pack = t.get("pack")
        sha = str(pack.get("sha256") or "") if isinstance(pack, dict) else ""
        course = str(t.get("course") or "")
        if sha and served and course and served.get(course) == sha:
            continue
        return False
    return True


#: 取清单失败的**非网络**原因（`fetch_task_list` 写进 `probe["error"]`）→ 响亮文案。
#: `"unreachable"` 不在这张表里：那是网络态，由 `_run_auto` 的 `hub_wait_sec` 窗口处理。
_TASKS_ERR_TEXT = {
    "unsupported": "hub 没有 /offline/tasks（老 hub，或回的不是清单）",
    "denied": "清单端点被拒（HUB_TOKEN 不一致）",
}


def _no_courses_msg(why: str) -> str:
    """「不知道跑哪几门课」的唯一文案（CFG 没填 + 清单用不了 ⇒ 响亮失败，不猜）。"""
    return (
        f"[offline] CFG.course 没填，且拿不到任务清单：{why}。\n"
        "  ① 填 CFG.course（可以多门，列表按顺序串行）；\n"
        "  ② 或让 hub 侧可用 /offline/tasks（同一版本的 hub_server.py）。"
    )


def _explicit_leases(cfg: dict, creds: dict, log: Callable[[str], None]) -> dict:
    """点名腿（`CFG.course`）的租约上下文（★M3 / P1-2 配套）：**先 claim 再取包**。

    为什么点名腿也要 claim（旧行为是不 claim、直接取包）：

      · **取包门**（P1-2）现在看 hold：本机上一段留下的 live hold（cell 中断重跑）会让
        **自己**取不到包；claim 判 `mine` 直接续上，包照取；
      · hub 侧「谁在跑这门课」只剩 hold 这一个真源（plan §3-M1a）：不 claim 的话，云机在跑
        而控制台看到「没人接手」——停滞告警 / 自动交接判据全部落空。

    没有可用的 hub 地址 ⇒ 返回**空 ctx**（老行为：纯离线 + 手动包，一切照旧）；claim 的
    409 分流与自动腿**同一条**（`_run_batch` 的 blockers）——“这课能不能在离线盘跑”由 hub
    说了算（AGENTS §5：训练操作唯一入口 = 控制台）。
    """
    hubs = (BOOT.hub_candidates or hub_candidates)(cfg, creds)
    if not hubs:
        log("没有可用的 hub 地址 ⇒ 点名腿不领租约（纯离线：取包/回传照旧）")
        return {}
    return {
        "hub": hubs[0],
        "token": str(creds.get("HUB_TOKEN") or ""),
        # 本机 worker 身份（持久化在 `<work>/.worker-id`）：hub 判 `mine` 直接续上，
        # 不会把自己上一段留下的租约当成别人的。
        "worker": (BOOT.worker_id_of or worker_id_of)(_queue_work_dir(cfg), log),
        "served": {},
    }


def _explicit_kinds(
    cfg: dict, creds: dict, log: Callable[[str], None]
) -> dict[str, str]:
    """点名腿的课程类型：`{course: "rl"|"bc"}`（查一次 `/offline/tasks`）。

    点名腿（`CFG.course`）不走 `resolve_courses`，拿不到清单里的 `kind`；不查就会把 BC
    课程当 RL 去 `claim_course`，被 hub 的 `bc_course` 拒掉。查不到清单 ⇒ 空表（全部按
    RL 处理，与旧行为一致：老 hub 没有 kind 字段，BC 课程本来就不该由点名腿跑）。
    """
    hubs = (BOOT.hub_candidates or hub_candidates)(cfg, creds)
    token = str(creds.get("HUB_TOKEN") or "")
    if not hubs or not token:
        return {}
    tasks = (BOOT.fetch_task_list or fetch_task_list)(
        hubs[0], token, log, worker=(BOOT.worker_id_of or worker_id_of)(_queue_work_dir(cfg), log)
    )
    if tasks is None:
        return {}
    return {
        str(t.get("course")): str(t.get("kind") or "rl")
        for t in tasks
        if t.get("course")
    }


def session_multi(courses: list[str], served: dict[str, str] | None = None) -> bool:
    """本批的产物根要不要按课程分层（`multi`）——判据是**本会话见过几门课**，不是本拍有几门。

    为什么不能用本拍的清单长度（2026-11-11 07:33 现场，o2-notax it163）：一门课跑挂之后重进的
    那一拍，清单里只剩它自己可领 ⇒ `len(tasks) == 1` ⇒ `multi=False` ⇒ 产物根从
    `<root>/<course>` 掉回**共享**的 `<root>`。那个根里躺着别的腿的 `it-300`，于是读出「本机
    段落已完成」⇒ `noop` rc=0 ⇒ 这份包被记成「本会话已跑过」⇒ 队列全终态 ⇒ 空转 300s 自行
    收工：真段停在 it162/163，只有人重跑 cell（新会话重新按多课分层）才恢复。

    判据里带上 `served`（本会话已跑过的课）：布局在一个会话里必须**稳定**，否则同一门课
    两次进店会落到两个根，第二次读到的是第一次不存在的账。
    """
    saw = {str(c) for c in (courses or ()) if str(c)}
    saw |= {str(c) for c in (served or {}) if str(c)}
    return len(saw) > 1



# ═══ part 10/12: 10_batch — 批与自动：_run_batch / _run_auto ═══
class BatchRunSpec(NamedTuple):
    """`_run_batch` 的旋钮袋（P0-3：9 参 → 一个对象）。"""

    cfg: dict
    creds: dict
    log: Callable[[str], None]
    keepalive_stop: Any
    courses: list[str]
    multi: bool
    leases: dict | None = None
    shas: dict[str, str] | None = None
    kinds: dict[str, str] | None = None


class _BatchLeg(NamedTuple):
    """一条课程腿的结果：主循环只看这四个信号，不再重复租约/异常分支。"""

    rc: int = 0
    blocked: str = ""
    gave_up: bool = False
    skipped: bool = False
    revoked: bool = False


def _run_batch_bc(
    cfg: dict,
    creds: dict,
    log: Callable[[str], None],
    keepalive_stop: threading.Event | None,
    course: str,
    rest: list[str],
) -> int:
    """BC 腿：反复领这门课的 BC job，跑到收官/停课/被别的主接管才交还。"""
    try:
        bc_rc = (BOOT.run_bc_course or run_bc_course)(
            cfg, creds, log, keepalive_stop, course=course
        )
    except SystemExit as e:
        if rest:
            log(
                f"课程 {course}（BC）未跑完（{e.code}）——串行到此为止，剩余 "
                f"{len(rest)} 门课未执行：{', '.join(rest)}"
            )
        raise
    if bc_rc != 0:
        log(
            f"课程 {course}（BC）退出 rc={bc_rc} ——串行到此为止；"
            + (f"剩余 {len(rest)} 门课未执行：{', '.join(rest)}" if rest else "它已是最后一门课")
        )
    elif rest:
        log(f"课程 {course}（BC）完成 —— 下一门：{rest[0]}")
    return bc_rc



class BatchRlAsk(NamedTuple):
    """`_run_batch_rl` 的旋钮袋（P0-3：8 参 → 一个对象）。

    失效面：`course` 与 `multi` 相邻（课名 vs 连跑开关）——互换后每门课都按「多课」跑；
    `ctx` 与 `rest` 互换让租约上下文读成剩余课列表。
    """

    cfg: dict
    creds: dict
    log: Callable[[str], None]
    keepalive_stop: threading.Event | None
    course: str
    multi: bool
    ctx: dict
    rest: list[str]

def _run_batch_rl(spec: BatchRlAsk) -> _BatchLeg:
    """RL 腿：领租约 →（心跳）→ run_one_course → 交还；中间态/放弃/跳过都收成信号。"""

    cfg, creds, log = spec.cfg, spec.creds, spec.log
    keepalive_stop, course, multi = spec.keepalive_stop, spec.course, spec.multi
    ctx, rest = spec.ctx, spec.rest
    lease = ""
    beat: threading.Event | None = None
    if ctx:
        lease, why = (BOOT.claim_course or claim_course)(
            ctx["hub"], ctx["token"], course, ctx["worker"], log
        )
        if why in (
            "busy",
            "pending_export",
            "completed",
            "not_offline",
            "held",
            "proto",
            "bc_course",
        ):
            # 自动交接的中间态：**本拍不跑**（不是「取不到包」的错误，也不进 skipped ——
            # 它会在 caller 的下一拍重问；旧口径「一律照旧跑」会在这里白跑一场）。
            log(
                f"课程 {course} 本拍不跑（{why}）"
                + (f"——继续看下一门：{rest[0]}" if rest else "——等下一拍")
            )
            return _BatchLeg(blocked=why)
        if why == "give_up":
            log(f"课程 {course} 本会话放弃（hub 触发导包到上界）——等下一门/等处理")
            return _BatchLeg(gave_up=True)
        if lease:
            beat = (BOOT.heartbeat_loop or heartbeat_loop)(
                ctx["hub"], ctx["token"], course, lease, log
            )
    progress: dict = {}
    try:
        rc = (BOOT.run_one_course or run_one_course)(
            CourseRunSpec(
                cfg,
                creds,
                log,
                keepalive_stop,
                course=course,
                multi=multi,
                lease=lease,
                progress=progress,
            )
        )
    except PackUnavailableError as e:
        # ★ 只放宽「取不到包」这一类（顺序必须在 `except SystemExit` **之前**，
        #   否则会被父类吃掉）：记一行 + 继续下一门；汇总与非零退出在循环之后。
        log(f"课程 {course} 跳过（取不到任务包）：{e.code}")
        if rest:
            log(f"  —— 继续下一门：{rest[0]}（末尾会汇总；训练失败/配置错误仍然立即停）")
        return _BatchLeg(skipped=True)
    except SystemExit as e:
        if rest:
            log(
                f"课程 {course} 未跑完（{e.code}）——串行到此为止，剩余 {len(rest)} 门课未执行："
                f"{', '.join(rest)}"
            )
        raise
    finally:
        if beat is not None:
            beat.set()
        if lease:
            (BOOT.release_course or release_course)(
                ctx["hub"], ctx["token"], course, lease, log
            )
    outcome = str(progress.get("outcome") or "")
    if outcome:
        log(f"课程 {course} 的租约结局：{outcome}（段已跑完并打包）")
    return _BatchLeg(rc=rc, revoked=outcome == "revoked")


def _run_batch(spec: BatchRunSpec) -> int:
    """串行跑一批课；返回 rc。失败分两类（plan/offline-switch-auto-bundle §3.5）：

      · **取不到任务包**（`PackUnavailableError`）⇒ 记一行、**跳过继续下一门**；末尾汇总，
        `M>0 ⇒ 非零 rc`，`N==0`（全跳过）⇒ 响亮 `SystemExit`；
      · 其它 `SystemExit`（课程名不一致 / 产物目录不完整）与训练 `rc≠0` ⇒ **照旧立即停**。

    `kinds` 非空时按 `{course: "rl"|"bc"}` 分流：`rl` 走 claim → 取包 → run_one_course；
    `bc` 走 `run_bc_course`（反复领本课的 BC job，不领课程租约）——两型都是**同一批**里
    的普通课程，按同一排序串行执行（2026-11-12：BC 不再只是空档兜底）。

    `leases` 非空时逐课领租约（best-effort）+ 心跳线程 + 跑完交还，并把跑成功的包 sha 记进
    `leases["served"]`（防自激）。租约的任何失败都**不影响**训练。
    """
    # 旧签名 9 参 → 一个 spec（P0-3）；下面一次展开，函数体逐字不动。
    cfg, creds, log = spec.cfg, spec.creds, spec.log
    keepalive_stop, courses, multi = spec.keepalive_stop, spec.courses, spec.multi
    leases, shas, kinds = spec.leases, spec.shas, spec.kinds
    rc = 0
    skipped: list[str] = []
    # 自动交接的两个「不跑」名单（§3.1a/§3.3a）：中间态（等下一拍）与会话放弃。
    blockers: dict[str, str] = {}
    gave_up: list[str] = []
    # ★M3：打点层报回「租约被撤销」（人强制解除了接管）的课——本会话不再领它
    # （段已跑完并打包；hub 也已经不收它了）。
    revoked: list[str] = []
    ran = 0
    for i, course in enumerate(courses):
        rest = courses[i + 1 :]
        log(f"===== [{i + 1}/{len(courses)}] 课程 {course} =====")
        kind = str((kinds or {}).get(course, "rl") or "rl").strip().lower()
        if kind == "bc":
            bc_rc = _run_batch_bc(cfg, creds, log, keepalive_stop, course, rest)
            if bc_rc != 0:
                return bc_rc
            ran += 1
            continue
        # 租约上下文取成局部 dict（不用 `leases[...]`）：helper 与交还都要用，而 `leases` 是
        # 可选的（None = 老行为、不领租约）。空 dict 即「这条腿不领」。
        leg = _run_batch_rl(BatchRlAsk(
            cfg=cfg,
            creds=creds,
            log=log,
            keepalive_stop=keepalive_stop,
            course=course,
            multi=multi,
            ctx=leases if leases is not None else {},
            rest=rest,
        ))
        if leg.blocked:
            blockers[course] = leg.blocked
            continue
        if leg.gave_up:
            gave_up.append(course)
            continue
        if leg.skipped:
            skipped.append(course)
            continue
        if leg.revoked:
            revoked.append(course)
        if leg.rc != 0:
            log(
                f"课程 {course} 退出 rc={leg.rc} ——串行到此为止；"
                + (f"剩余 {len(rest)} 门课未执行：{', '.join(rest)}" if rest else "它已是最后一门课")
            )
            return leg.rc
        ran += 1
        if leases is not None and shas:
            sha = str(shas.get(course) or "")
            if sha:
                leases["served"][course] = sha
        if rest:
            log(f"课程 {course} 完成 —— 下一门：{rest[0]}")
    if skipped:
        done = len(courses) - len(skipped)
        log(
            f"本会话完成 {done} 门 / 跳过 {len(skipped)} 门（取不到任务包）"
            f"：{', '.join(skipped)}"
        )
        if done == 0:
            # 响亮失败：一门都没跑（**不谎报成功**）。注意这与「向 hub 问清单、队列为空」
            # 是两回事 —— 后者是正常的没事干（plan/offline-task-discovery §3.3）。
            raise SystemExit(
                f"[offline] 没有任何一门课拿到任务包（{len(skipped)} 门全被跳过）："
                f"{', '.join(skipped)}\n"
                "  ① hub 取包：控制台「导出任务包」→ 保持 hub 在线 → 重跑本 cell；\n"
                "  ② 手动送包：控制台下载 task-<课>.zip → 上传到本 notebook（或写进 "
                "CFG['task_zip']）→ 重跑本 cell。"
            )
        return rc if rc else 1
    if leases is not None:
        # 回填给 `_run_auto`：它据此决定「这拍到底跑了没有」与「下拍跳过谁」。
        leases["blockers"] = blockers
        leases["gave_up"] = gave_up
        leases["revoked"] = revoked
        leases["ran"] = ran
    if blockers or gave_up:
        log(
            f"本拍结束：跑了 {ran} 门；{len(blockers)} 门等下一拍"
            f"（{', '.join(f'{c}:{w}' for c, w in blockers.items()) or '无'}）；"
            f"{len(gave_up)} 门本会话放弃（{', '.join(gave_up) or '无'}）"
        )
    else:
        log(f"全部课程完成（{len(courses)} 门）：{', '.join(courses)}")
    return rc


def _run_task_round(
    cfg: dict,
    creds: dict,
    log: Callable[[str], None],
    keepalive_stop: threading.Event | None,
    tasks: list[dict],
    served: dict[str, str],
    worker: str,
) -> tuple[int, dict]:
    """本拍有活：建租约上下文 → `_run_batch`。返回 `(rc, leases)`（`leases` 里带着中间态）。"""
    hubs = (BOOT.hub_candidates or hub_candidates)(cfg, creds)
    leases = {
        "hub": hubs[0] if hubs else "",
        "token": str(creds.get("HUB_TOKEN") or ""),
        "worker": worker,
        "served": served,
    }
    kind_map = {str(t["course"]): str(t.get("kind") or "rl") for t in tasks}
    # 只在真有 BC 课时多传一个参数：RL-only 的批保持旧调用形状（测试桩 / 旧调用方都不用改），
    # 而 BC 课一旦出现就与 RL 课走同一次 `_run_batch`。
    batch_kwargs = {"kinds": kind_map} if "bc" in kind_map.values() else {}
    rc = BOOT.run_batch(BatchRunSpec(
        cfg,
        creds,
        log,
        keepalive_stop,
        [str(t["course"]) for t in tasks],
        multi=session_multi([str(t["course"]) for t in tasks], served),
        leases=leases,
        shas={str(t["course"]): str(t.get("pack_sha256") or "") for t in tasks},
        **batch_kwargs,
    ))
    return rc, leases


def _record_round_outcome(
    leases: dict, gave_up: set[str], poll: float, log: Callable[[str], None]
) -> bool:
    """记下本拍的放弃/撤销课，并判定「只是交接中间态」。

    返回 True = 本拍一门没跑、只是 `pending_export` / `busy` 这类中间态（调用方要 backoff，
    但**不消耗** `idle_wait_sec`：排导包的几分钟不能算空转）。
    """
    gave_up.update(leases.get("gave_up") or [])
    # ★M3：租约在段内被撤销的课（人强制解除接管）——本会话不再领它（段已跑完并打包）。
    # 与 `gave_up`（hub 触发导包到上界）同一处理，只是原因不同。
    revoked_now = leases.get("revoked")
    if revoked_now:
        log("本会话不再领这些课（租约已被撤销）：" + "、".join(str(c) for c in revoked_now))
        gave_up.update(str(c) for c in revoked_now)
    raw_blockers = leases.get("blockers")
    blockers: dict[str, str] = raw_blockers if isinstance(raw_blockers, dict) else {}
    if leases.get("ran") or not (blockers or leases.get("gave_up")):
        return False
    log(
        f"本拍没有可跑的课（{', '.join(sorted(blockers)) or '交接中'}）"
        f"—— {poll:.0f}s 后再问（不占 idle 预算）"
    )
    return True



class BlackoutAsk(NamedTuple):
    """`_wait_out_a_hub_blackout` 的旋钮袋（P0-3：8 参 → 一个对象）。

    失效面：`waited` 与 `hub_wait` 相邻（已等 vs 上限）——互换后第一拍就判超限；
    `start` 与 `budget` 互换让会话预算读成单调钟起点。
    """

    waited: float
    hub_wait: float
    poll: float
    log: Callable[[str], None]
    keepalive_stop: threading.Event | None
    budget: float
    start: float
    rc: int

def _wait_out_a_hub_blackout(spec: BlackoutAsk) -> int | None:
    """清单连不上的这一拍：`None` = 继续等；`int` = 该收工的 rc。

    ``hub_wait_sec=0`` ⇒ 第一拍就收工（人要“立刻放弃”时的开关）。为什么默认等满 1800s：
    kernel 默认不退出，提前放弃省不下配额，而 hub 回来了还能把剩下的几小时用上。
    """

    waited, hub_wait, poll = spec.waited, spec.hub_wait, spec.poll
    log, keepalive_stop = spec.log, spec.keepalive_stop
    budget, start, rc = spec.budget, spec.start, spec.rc
    if waited >= hub_wait:
        log(
            f"hub 清单已 {waited:.0f}s 连不上（上限 hub_wait_sec={hub_wait:g}s）⇒ 收工。\n"
            "  hub_url 可能已失效（cloudflared quick tunnel 换域名）："
            "把当前地址写进 Kaggle Secrets 的 HUB_URL（或 CFG.hub_url）后重跑本 cell。"
        )
        return 3
    if keepalive_stop is not None and keepalive_stop.is_set():
        log("收到停机信号 ⇒ 收工")
        return rc
    if budget > 0 and time.monotonic() - start >= budget:
        log(f"会话预算 session_budget_sec={budget:.0f}s 用尽 ⇒ 收工")
        return rc
    log(f"hub 清单还连不上 —— {poll:g}s 后再问（已等 {waited:.0f}s / 上限 {hub_wait:g}s）")
    return None


class _AutoKnobs(NamedTuple):
    """`_run_auto` 的七个数值/模式旋钮（`0` 是合法值，不能用 `or 缺省`）。"""

    mode: str
    budget: float
    idle_wait: float
    idle_wait_terminal: float
    poll: float
    hub_wait: float


def _auto_knobs(cfg: dict) -> _AutoKnobs:
    def _num(key: str, default: float) -> float:
        """数值旋钮（**`0` 是合法值**：`or 缺省` 那套写法会把「立刻收工」悄悄变成等半小时）。"""
        v = cfg.get(key)
        if v is None or v == "":
            return default
        try:
            return float(v)
        except (TypeError, ValueError):
            return default

    return _AutoKnobs(
        mode=str(cfg.get("queue_mode") or "drain").strip().lower(),
        budget=_num("session_budget_sec", 0.0),  # 0 = 不限（与逐段的 budget_sec 不是一把旋钮）
        idle_wait=_num("idle_wait_sec", _num("wait_pack_sec", DEFAULT_WAIT_SEC)),
        # 终态窗口：**独立**锚点与预算（不占 idle_wait_sec——「没活了」与「活还没到」是两件事）。
        idle_wait_terminal=_num("idle_wait_terminal_sec", IDLE_WAIT_TERMINAL_SEC),
        poll=_num("queue_poll_sec", DEFAULT_QUEUE_POLL_SEC),
        #: 清单连不上时的独立窗口（网络态，不占 idle 预算；理由见 `HUB_WAIT_SEC`）。
        hub_wait=_num("hub_wait_sec", HUB_WAIT_SEC),
    )


def _take_bc_when_idle(
    cfg: dict, creds: dict, log: Callable[[str], None], holds: dict
) -> bool:
    """空档（清单都払不到 / 都被别人持有）里顺路领一份 BC 作业跑掉（★M5）。

    返回 True = 真跑了一份（调用方据此重置空转锚：干了活就不算 idle，否则一段长 BC
    会把 `idle_wait_sec` 提前吃满——会话看着有产出却自我收工）。
    """
    summary = try_take_bc_job(cfg, creds, log, holding=bool(holds.get("mine")))
    if not summary:
        return False
    log(summary)
    return True


def _auto_blackout_step(
    hub_since: float | None,
    now: float,
    *,
    knobs: _AutoKnobs,
    keepalive_stop: threading.Event | None,
    start: float,
    rc: int,
    log: Callable[[str], None],
) -> tuple[int | None, float | None]:
    """hub 清单连不上的一拍：起锚/报等待/到顶收工；返回 `(退出 rc 或 None, 新锚)`。"""
    if hub_since is None:
        hub_since = now
        log(
            "hub 清单连不上 —— 先不判死："
            f"每 {knobs.poll:g}s 再问，上限 hub_wait_sec={knobs.hub_wait:g}s（不占 idle 预算）"
        )
    _rc = _wait_out_a_hub_blackout(BlackoutAsk(
        waited=now - hub_since,
        hub_wait=knobs.hub_wait,
        poll=knobs.poll,
        log=log,
        keepalive_stop=keepalive_stop,
        budget=knobs.budget,
        start=start,
        rc=rc,
    ))
    return _rc, hub_since


def _auto_blocked_step(
    blocked_rows: list[dict],
    *,
    knobs: _AutoKnobs,
    keepalive_stop: threading.Event | None,
    start: float,
    rc: int,
    log: Callable[[str], None],
) -> tuple[int | None, float]:
    """「有活但都被别人持有」的一拍：报出持有者与退避秒数；返回 `(退出 rc 或 None, wait)`。"""
    wait = blocked_poll_sec(blocked_rows, knobs.poll)
    log(
        "清单里有活但都被别人持有："
        + "、".join(
            f"{b['course']}@{b['holder'] or '?'}（{float(b['expires_in']):.0f}s 后过期）"
            for b in blocked_rows
        )
        + f"—— {wait:g}s 后再问（不占 idle 预算）"
    )
    if keepalive_stop is not None and keepalive_stop.is_set():
        log("收到停机信号 ⇒ 收工")
        return rc, wait
    if knobs.budget > 0 and time.monotonic() - start >= knobs.budget:
        log(f"会话预算 session_budget_sec={knobs.budget:.0f}s 用尽 ⇒ 收工")
        return rc, wait
    return None, wait



class TerminalAsk(NamedTuple):
    """`_auto_terminal_step` 的旋钮袋（P0-3：8 参 → 一个对象）。

    失效面：`terminal_since` 与 `now` 相邻（锚点 vs 当下）——互换后等待窗口变负、立刻收工；
    `start` 与 `rc` 互换让预算起点变退出码。
    """

    terminal_since: float | None
    now: float
    names: str
    knobs: _AutoKnobs
    keepalive_stop: threading.Event | None
    start: float
    rc: int
    log: Callable[[str], None]

def _auto_terminal_step(spec: TerminalAsk) -> tuple[int | None, float | None]:
    """清单全终态的一拍：起锚/到顶收工/报等待；返回 `(退出 rc 或 None, 新锚)`。"""

    terminal_since, now, names = spec.terminal_since, spec.now, spec.names
    knobs, keepalive_stop = spec.knobs, spec.keepalive_stop
    start, rc, log = spec.start, spec.rc, spec.log
    if terminal_since is None:
        terminal_since = now
        log(
            "清单全为终态（completed / not_offline）或本会话已跑过它的包："
            + names
            + f" —— 等 {knobs.idle_wait_terminal:.0f}s 确认无人介入后收工"
            "（要立刻收工把它设成 0；要恢复旧行为设成 1800）"
        )
    if now - terminal_since >= knobs.idle_wait_terminal:
        log(f"清单全终态且已等满 idle_wait_terminal_sec={knobs.idle_wait_terminal:.0f}s ⇒ 收工")
        return rc, terminal_since
    if knobs.budget > 0 and now - start >= knobs.budget:
        log(f"会话预算 session_budget_sec={knobs.budget:.0f}s 用尽 ⇒ 收工")
        return rc, terminal_since
    if keepalive_stop is not None and keepalive_stop.is_set():
        log("收到停机信号 ⇒ 收工")
        return rc, terminal_since
    log(
        f"清单全终态 —— {knobs.poll:.0f}s 后再问"
        f"（已等 {now - terminal_since:.0f}s / 上限 {knobs.idle_wait_terminal:.0f}s）"
    )
    return None, terminal_since


def _run_auto(
    cfg: dict, creds: dict, log: Callable[[str], None], keepalive_stop: Any
) -> int:
    """`CFG.course` 留空时的队列循环（plan/offline-task-discovery §3.3）。

    一轮：问清单 → 领租约 → 取包 → 跑完 → 交还 → 记 `served[course]=包 sha`。
    队列空 ⇒ `queue_mode="once"` 直接收工；缺省 `"drain"` 驻守轮询，直到
    `idle_wait_sec` / `session_budget_sec` 用尽或收到停机信号（**空队列不是错误**）。
    ★ 2026-10-07：清单**全为终态**（或本会话已跑过它的包）⇒ 用**独立**的短窗口
    `idle_wait_terminal_sec` 收工——再等也不会自己变好，只有人介入才复活（`all_terminal`）。

    ★ 2026-11-12：清单里的 BC 课程（`kind=bc`）与 RL 课程一起进同一个 `_run_batch`、
    按同一排序串行执行；`_idle_take_bc()` 只是「清单为空 / 全被别人持有」时的兜底腿，
    不再是 BC 的主入口。
    """
    served: dict[str, str] = {}
    probe: dict = {}
    #: 本会话已放弃的课（hub 触发导包到上界）：别再每轮领一次（`resolve_courses(skip=…)`）。
    gave_up: set[str] = set()
    rc = 0
    knobs = _auto_knobs(cfg)
    #: ★M5：本盘自己此刻还持着的课（`resolve_courses` 回填）——BC 前置闸读它（Q5）。
    holds: dict = {}
    start = time.monotonic()
    idle_since = start
    #: 终态窗口的锚点（`None` = 本拍不是「全终态」）。在**非终态**的每一拍复位。
    terminal_since: float | None = None
    #: 清单连不上的锚点（`None` = 本拍取到了清单）。取到清单即复位。
    hub_since: float | None = None
    while True:
        # 本机 worker id 在**取清单之前**备好：`resolve_courses` 要拿它认「自己的租约」
        # （hub 判 `mine` 直接续上——否则 cell 中断重跑会白等 900s TTL，G1 的原始动机）。
        # 它持久化在 `<work>/.worker-id`，重复调用只读文件（不打日志）。
        worker = (BOOT.worker_id_of or worker_id_of)(_queue_work_dir(cfg), log)
        holds.clear()
        tasks, blocked_rows, manifest = (BOOT.resolve_courses or resolve_courses)(CoursesAsk(
            cfg=cfg,
            creds=creds,
            log=log,
            served=served,
            probe=probe,
            skip=gave_up,
            worker=worker,
            holds=holds,
        ))
        if probe.get("unreachable"):
            # 2026-11-20 事故（Kaggle 排队 30h 后开机 5 秒 SystemExit）：连不上是**网络态**，
            # 不是「不知道跑哪几门课」。等它回来（开机 DNS 未就绪 / 网络抖动 / 隧道刚重启），
            # 但窗口有限（`hub_wait_sec`），过了才响亮收工。也**不消耗** idle 预算：
            # 我们还不知道有没有活。
            _rc, hub_since = _auto_blackout_step(
                hub_since,
                time.monotonic(),
                knobs=knobs,
                keepalive_stop=keepalive_stop,
                start=start,
                rc=rc,
                log=log,
            )
            if _rc is not None:
                return _rc
            time.sleep(knobs.poll)
            continue
        hub_since = None
        if tasks:
            idle_since = time.monotonic()
            terminal_since = None  # 有活 ⇒ 终态窗口作废（下一拍若全终态，重新起算）
            batch_rc, leases = _run_task_round(
                cfg, creds, log, keepalive_stop, tasks, served, worker
            )
            rc = batch_rc or rc
            if _record_round_outcome(leases, gave_up, knobs.poll, log):
                # 中间态（导包是分钟级 / 别的课在跑）：backoff，但**不消耗** idle 预算。
                if _take_bc_when_idle(cfg, creds, log, holds):  # ★M5：空档里领一份 BC
                    idle_since = time.monotonic()
                time.sleep(knobs.poll)
            continue
        # ★P1-9（R3-g）：`tasks` 空但 `blocked` 非空 = 「还得等一会儿」（别人的有效租约，
        # 通常等 release / TTL / 接管），与「空队列」是两件事：退避再问、**不消耗**
        # `idle_wait_sec`（重置 idle 锚点），只受会话预算与停机信号约束。
        # ⚠ 与上面 `leases["blockers"]`（tasks 非空时的交接中间态）同名不同物。
        if blocked_rows:
            _take_bc_when_idle(cfg, creds, log, holds)  # ★M5：都被别人持着 ⇒ 空档领 BC
            _rc, wait = _auto_blocked_step(
                blocked_rows,
                knobs=knobs,
                keepalive_stop=keepalive_stop,
                start=start,
                rc=rc,
                log=log,
            )
            if _rc is not None:
                return _rc
            idle_since = time.monotonic()
            terminal_since = None  # 有活（被别人持有）⇒ 同上，别让终态窗口提前收工
            time.sleep(wait)
            continue
        if knobs.mode != "drain":
            log("队列为空（queue_mode=once）⇒ 收工（rc=0：没活干不是失败）")
            return rc
        # ★ 2026-10-07：清单**全为终态**（跑满待人重导包 / 人固定在离线之外）或**本会话已跑过这份包**
        #   ⇒ 再等也不会自己变好（只有人介入才复活）。用**独立**的短窗口收工，而不是烧满
        #   `idle_wait_sec`（现场：17:04 已全终态，却空转到 17:33 = 29 分钟）。
        #   判据走 `all_terminal(manifest, served)`——注意是**原始清单**：`tasks`/`blocked_rows` 都不带 `state`。
        if all_terminal(manifest, served):
            now = time.monotonic()
            _rc, terminal_since = _auto_terminal_step(TerminalAsk(
                terminal_since=terminal_since,
                now=now,
                names="、".join(str(t.get("course") or "?") for t in manifest),
                knobs=knobs,
                keepalive_stop=keepalive_stop,
                start=start,
                rc=rc,
                log=log,
            ))
            if _rc is not None:
                return _rc
            time.sleep(knobs.poll)
            continue
        terminal_since = None
        waited = time.monotonic() - idle_since
        if waited >= knobs.idle_wait:
            log(f"队列空且已等满 idle_wait_sec={knobs.idle_wait:.0f}s ⇒ 收工")
            return rc
        if knobs.budget > 0 and time.monotonic() - start >= knobs.budget:
            log(f"会话预算 session_budget_sec={knobs.budget:.0f}s 用尽 ⇒ 收工")
            return rc
        if keepalive_stop is not None and keepalive_stop.is_set():
            log("收到停机信号 ⇒ 收工")
            return rc
        log(
            f"队列为空 —— {knobs.poll:.0f}s 后再问一次"
            f"（idle 已等 {waited:.0f}s / 上限 {knobs.idle_wait:.0f}s）"
        )
        if _take_bc_when_idle(cfg, creds, log, holds):  # ★M5：队列空 = 自主盘最典型的空档
            idle_since = time.monotonic()
        time.sleep(knobs.poll)

# ═══ part 11/12: 11_bc — BC 腿：代码就绪 / 取一次 BC 作业 / run_bc_course / try_take_bc_job ═══
def _bc_code_ready() -> bool:
    """包内 `remote.worker` 是否已经可导入（冷启动判据，不触发下载）。

    用 `importlib.import_module` 而不是 `from remote.worker import worker_loop`：这里要的是
    **「导得进来吗」这个事实**，不是那个符号 —— 静态 import 会立刻报 F401（一条 forever 的
    `noqa`），而它在运行期的语义是「拿个名字然后不用」。"""
    try:
        importlib.import_module("remote.worker")
    except ImportError:
        return False
    return True


def _ensure_bc_code(hub: str, token: str, log: Callable[[str], None]) -> None:
    """BC 冷启动：没有任务包也要能拿到**同一权威源**的代码（hub `/code`）。

    旧 BC 兜底腿要求 `/tmp/worker-code` 已存在 —— 那份代码只有跑过 RL 任务包才会铺下来。
    BC 既然与 RL 同等对待，就不能再依赖「先跑一门 RL」。这里复用 `ensure_code` 的权威序
    （任务包 → hub `/code` → 本机产物；本次 `pack=None`），把代码铺进 `CODE_DIR` 后再
    导入 `remote.worker`。
    """
    if BOOT.bc_code_ready():
        return
    log("BC：本机还没有包内代码 ⇒ 从 hub /code 取一份（与 RL 任务包同一权威源）")
    (BOOT.ensure_code or ensure_code)(None, log, hub=hub, token=token)


def _run_bc_once(
    cfg: dict,
    hub: str,
    token: str,
    log: Callable[[str], None],
    *,
    course: str = "",
) -> int:
    """真的去领一份 BC 作业并跑完 → 处理了几份（★M5/Q5）。

    `course` 非空 ⇒ 只领这门的 BC job（课程级 drain 用）；空 ⇒ 旧行为（任意 BC job）。

    **公开端口 = 注入点**：单测替换 `BOOT.run_bc_once`，不在单测里拉包内代码 / 不起网络。

    代理 = 包内 `remote.worker.worker_loop(once=True, role="offline")`：它自己 peek →
    claim → `run_one_round`（**同一套单 job 生命周期**，不与协作盘另写一份）。归属闸
    天然只放行 bc：ppo 作业全是在线归属，自主角色领不到；bc 是双角色 kind（Q5）⇒
    「只领 BC」不需要新端点。

    ★ 领 BC 后**不得再 claim 课程**（到跑完/让出）：本函数是**阻塞**的（`once=True` 跑到
    作业终局才回来），调用点（`_run_auto` 的空档分支）在它返回前不会回课程轮询。
    """
    code_dir = str(BOOT.code_dir or CODE_DIR)
    if code_dir not in sys.path:
        sys.path.insert(0, code_dir)
    # 包内代码（顶层 import 会破 standalone 契约：取到任务包之前 `remote` 不存在）。
    from remote.bc_job import resolve_ppo_backend
    from remote.worker import WorkerLoopSpec, worker_loop

    # ★ 2026-11-13（TPU 云机现场）：`auto` 必须在进 worker 之前解析掉 —— 否则 worker 只做
    # 兜底归一化，并打一行「--device 'auto' 未经解析，worker 兜底为 cpu」。
    # ★ 2026-11-13（BC 上 TPU）：解析用 RL 腿同一份 `resolve_device`（CUDA → TPU → CPU）；
    # `use_multi_gpu=False` 保持 BC「多卡必须显式 cuda-dp」的既有纪律（auto 不悄悄开 DP）。
    # Paddle 后端没有 XLA 路径 ⇒ 仍交给 `normalize_job_device` 问 paddle 的 CUDA。
    raw_dev = str(cfg.get("device") or "auto").strip().lower() or "auto"
    if raw_dev != "auto":
        device = raw_dev
    else:
        device = str(cfg.get("device_resolved") or "")
        if not device or device == "auto":
            backend = resolve_ppo_backend(str(cfg.get("backend") or "auto"))
            if backend == "paddle":
                from remote.bc_job import normalize_job_device

                device = normalize_job_device("auto", "paddle")
            else:
                from remote.notebook_runtime import resolve_device  # CODE_DIR 已在 sys.path 上

                device = resolve_device({"device": "auto", "use_multi_gpu": False}, log)
            cfg["device_resolved"] = device

    return int(
        (BOOT.worker_loop or worker_loop)(
            WorkerLoopSpec(
                base_url=hub,
                token=token,
                work_dir=_queue_work_dir(cfg),
                device=device,
                torch_threads=int(cfg.get("threads") or 0),
                poll_sec=BC_POLL_SEC,
                once=True,
                max_idle_sec=BC_TAKE_IDLE_SEC,
                role="offline",
                # 课程筛选只作用于 peek 的**响应候选**；请求本身不带课程（poll 路径的形参围栏）。
                job_filter=(
                    (lambda c: str(c.get("course") or "") == course) if course else None
                ),
                log=log,
            )
        )
    )


def run_bc_course(
    cfg: dict,
    creds: dict,
    log: Callable[[str], None],
    keepalive_stop: Any,
    *,
    course: str,
) -> int:
    """把一门 BC 课程当**课程级任务**跑到收官（2026-11-12：与 RL 课程同等对待）。

    旧口径（★M5）只在「队列空了 / 全被别人持有」的空档领一份 BC——BC 是兜底腿，
    有人占着 RL 课时 BC 课永远排在后面。现在 `/offline/tasks` 把 BC 课列成 `kind=bc` 的
    普通课程行，`_run_batch` 按同一排序执行它，本函数就是它的执行腿：

      · 反复调 `BOOT.run_bc_once(course=…)` 领**这门课**的 BC job（hub 的 `bc-exclusive.json`
        是课程级独占锁，同一时刻只有一台盘能跑）；
      · 一份 job 跑完立刻再问（`accept_result` 会 clear 课程的 BC 独占与进度锚，不占 900s）；
      · 课程 `completed` / `not_offline` / 被别的盘独占 / 停机 / 会话预算用尽 ⇒ 返回 0
        （交还课程，`_run_batch` 继续下一门）；
      · 连续 `idle_wait_sec` 没有可领的 job ⇒ 返回 0（在线 trainer 还没发布下一份）；
      · job 失败（rc<0）⇒ 返回 1（与 RL 的 `rc≠0 立即停` 同一条纪律）。
    """
    hubs = (BOOT.hub_candidates or hub_candidates)(cfg, creds)
    token = str(creds.get("HUB_TOKEN") or "")
    if not hubs or not token:
        log(f"BC 课程 {course}：没有 hub/token ⇒ 本拍不跑（这门课由在线 trainer 发布 job）")
        return 0
    worker = (BOOT.worker_id_of or worker_id_of)(_queue_work_dir(cfg), log)

    def _num(key: str, default: float) -> float:
        raw = cfg.get(key)
        if raw is None or raw == "":
            return default
        try:
            return float(raw)
        except (TypeError, ValueError):
            return default

    budget = _num("session_budget_sec", 0.0)  # 0 = 不限
    idle_wait = _num("idle_wait_sec", DEFAULT_WAIT_SEC)
    if idle_wait <= 0:
        idle_wait = DEFAULT_WAIT_SEC
    start = time.monotonic()
    idle_since = start
    last_wait_log = start - 300.0
    while True:
        if keepalive_stop is not None and keepalive_stop.is_set():
            log(f"BC 课程 {course}：收到停机信号 ⇒ 交还本课")
            return 0
        if budget > 0 and time.monotonic() - start >= budget:
            log(f"BC 课程 {course}：会话预算 session_budget_sec={budget:.0f}s 用尽 ⇒ 交还本课")
            return 0
        # 静默取清单：BC 课可能在等下一份 job，每 5s 打一遍「清单 N 条」会把日志刷爆。
        # 取不到时由下面这一行说明（错误本身仍可见）。
        tasks = (BOOT.fetch_task_list or fetch_task_list)(
            hubs[0], token, lambda _m: None, worker=worker
        )
        if tasks is None:
            log(f"BC 课程 {course}：清单取不到 ⇒ 本拍收工（下一拍再来）")
            return 0
        row = next(
            (t for t in tasks if str(t.get("course") or "") == course), None
        )
        if row is None:
            log(f"BC 课程 {course}：清单里没有它（停课/未开课）⇒ 本课收工")
            return 0
        state = str(row.get("state") or "")
        if state in ("completed", "not_offline"):
            log(f"BC 课程 {course}：{state} ⇒ 本课收工")
            return 0
        if str(row.get("kind") or "rl") != "bc":
            log(f"BC 课程 {course}：清单说 kind={row.get('kind')!r}（不是 bc）⇒ 本课收工")
            return 0
        owner = str(row.get("bc_owner") or "")
        if (owner or row.get("bc_job")) and owner != worker:
            log(f"BC 课程 {course}：已被 {owner or '未知'} 独占 ⇒ 换下一门")
            return 0
        # 只有确认「这门课现在真的可跑」才取代码：已收官/被别人独占的课不该白拉一份。
        try:
            _ensure_bc_code(hubs[0], token, log)
        except SystemExit as e:
            log(f"BC 课程 {course}：代码引导失败（{e.code}）⇒ 本课收工")
            return 1
        except Exception as e:
            log(f"BC 课程 {course}：代码引导异常（{type(e).__name__}: {e}）⇒ 本课收工")
            return 1
        done = BOOT.run_bc_once(cfg, hubs[0], token, log, course=course)
        if done < 0:
            log(f"BC 课程 {course}：本份 job 失败（rc={done}）⇒ 停止本课")
            return 1
        now = time.monotonic()
        if done > 0:
            # 干了活就不算 idle（与 `_idle_take_bc` 同一口径）。
            idle_since = now
            last_wait_log = now - 300.0
            continue
        if now - idle_since >= idle_wait:
            log(
                f"BC 课程 {course}：{idle_wait:.0f}s 没有可领的 job ⇒ 本课收工（下一拍再来）"
            )
            return 0
        if now - last_wait_log >= 300.0:
            log(
                f"BC 课程 {course}：等下一轮 BC job（已等 {now - idle_since:.0f}s / "
                f"上限 {idle_wait:.0f}s）"
            )
            last_wait_log = now
        time.sleep(BC_POLL_SEC)


def try_take_bc_job(
    cfg: dict,
    creds: dict,
    log: Callable[[str], None],
    *,
    holding: bool = False,
) -> str:
    """空档里顺路领一份 BC 作业跑掉 → 一句话摘要；不该领 / 没领到 ⇒ `""`（★M5 / 需求 7）。

    为什么这条路落在自主腿：Q5 定死「BC 两型均可领」，而自主盘的空档（清单里全是别人的
    hold / 队列空但会话还在 wait）正是白白的算力——今天它只能轮询。

    前置闸（两条，与 hub 侧同源，写在这里只为省一趟往返）：
      · `holding=True`（本 worker 此刻带着课程 hold）⇒ 直接不领——Q5 的「hold 与 BC 互斥」
        （**真正的闸在 hub**：`claim_offline` 的 busy 腿与 `role_blocked` 的 drain 腿）；
      · hub 地址 / token 缺一、或包内代码还没就绪 ⇒ 不领（这条腿是 best-effort，
        绝不打断课程主循环）。

    失败一律**消化成本地日志**（不抛）：一段白跑的 BC 不该把整个会话带走。
    """
    if holding:
        return ""
    hubs = (BOOT.hub_candidates or hub_candidates)(cfg, creds)
    token = str(creds.get("HUB_TOKEN") or "")
    if not hubs or not token:
        return ""
    if not Path(BOOT.code_dir or CODE_DIR).is_dir():
        log("BC：本机还没有包内代码（先跑一门课 / 用任务包引导）——这一拍不领")
        return ""
    try:
        done = BOOT.run_bc_once(cfg, hubs[0], token, log)
    except SystemExit as e:  # 设备探测 FATAL 走 SystemExit：同样是「这条腿不致命」
        log(f"BC 领取/执行失败（不致命，不影响课程主循环）：SystemExit: {e.code}")
        return ""
    except Exception as e:  # 这条腿 best-effort：任何异常都只记一行，不上抛
        log(f"BC 领取/执行失败（不致命，不影响课程主循环）：{type(e).__name__}: {e}")
        return ""
    if done <= 0:
        return ""
    return f"BC：本轮跑完 {done} 份作业并已交回（hub={hubs[0]}）"



# ═══ part 12/12: 12_entry — 入口：run（三步曲编排）+ _redact ═══
#: 缺省端口：九个实现此时都已定义（`02_consts` / `07_queue` / `09_session` / `10_batch` /
#: `11_bc`），这一行是它们在本模块唯一的点名处。
BOOT = BootPorts(
    load_deliverable=_load_deliverable,
    load_tailscale_boot=_load_tailscale_boot,
    load_land_provider=_load_land_provider,
    post_json=_post_json,
    run_batch=_run_batch,
    explicit_leases=_explicit_leases,
    bc_code_ready=_bc_code_ready,
    run_bc_once=_run_bc_once,
    build_opener=_build_opener,
)


def run(
    cfg: dict,
    log: Callable[[str], None],
    secret: Callable[..., str],
    keepalive_stop: Any = None,
) -> int:
    """cell 的唯一入口。返回 rc（交给 `SystemExit`）。

    `cfg` 见 `ipynb/battle.offline.ipynb` 的 CFG。两条路（2026-09-25 新增第二条）：

      · **`CFG.course` 非空** ⇒ 点名跑哪几门，顺序即执行序（★M3 起**先 claim 再取包**，
        理由见 `_explicit_leases`：取包门要看 hold，而「谁在跑」只剩 hold 一个真源）。
        塞拿到包的课**跳过继续**下一门（末尾汇总、`M>0` 非零 rc、全跳过 ⇒ 响亮 `SystemExit`）；
        配置错误与训练 `rc≠0` 照旧**立即停**；
      · **`CFG.course` 留空** ⇒ **向 hub 问清单**（`GET /offline/tasks`）：可领的逐个
        `claim` → 取包 → 跑完 → `release`；`queue_mode` 缺省 `drain`（跑完一批继续驻守），
        受 `session_budget_sec` / `idle_wait_sec` / 停机信号限制；**队列空 = 正常收工（rc=0）**。
        老 hub（没有清单端点）⇒ 降级回「必须填 course」，此时空 ⇒ `SystemExit`。

    边界（评审 X1，与 plan/offline-switch-auto-bundle §3.5 是同一句话的两半）：
    「**点名**（CFG 或清单）要跑的课取不到包」是**异常**（响亮）；「队列本来就空」是**正常**。
    """
    # ★ 凭据一律在任何网络改动**之前**读完（2026-09-17 Kaggle 事故的时序约束）：
    #   userspace 引导会把平台 Secrets（公网 HTTPS）变成够不着的东西。
    creds = {
        "HUB_TOKEN": secret("HUB_TOKEN", cfg.get("hub_token")),
        # `HUB_URL`：Secrets 里的公网隧道地址（优先于 CFG.hub_url）。为什么需要它：
        #   `CFG.hub_url` 是**存 notebook 时**的字面量，而 quick tunnel 换域名是常态
        #   ⇒ 排队 30h 后拿到的是一串已不存在的域名（2026-11-20 两次事故）。Secrets
        #   可以在不重存 notebook 的前提下跟新地址。
        "HUB_URL": secret("HUB_URL", ""),
        "HUB_IP": secret("HUB_IP", cfg.get("hub_ip")),
        "TS_AUTHKEY": secret("TS_AUTHKEY", cfg.get("ts_authkey")),
    }
    log("凭据就绪（值不落日志）：" + (", ".join(k for k, v in creds.items() if v) or "（一个都没读到）"))
    explicit = BOOT.load_deliverable().requested_courses(cfg)
    if explicit:
        log(f"课程队列（{len(explicit)} 门，串行，CFG 点名）：{', '.join(explicit)}")
        explicit_kinds = _explicit_kinds(cfg, creds, log)
        # 老 hub 没有 `kind`（空表）⇒ 逐字旧行为：全部按 RL 跑。
        return BOOT.run_batch(
            BatchRunSpec(
                cfg,
                creds,
                log,
                keepalive_stop,
                explicit,
                multi=len(explicit) > 1,
                leases=BOOT.explicit_leases(cfg, creds, log),
                kinds=explicit_kinds or None,
            )
        )
    if not bool(cfg.get("auto_discover", True)):
        # 显式关掉自动发现 = 「我就是要手填 course」的口径 ⇒ 与今天逐字相同地响亮拒。
        raise SystemExit(
            "[offline] CFG.course 没填，且 auto_discover=False ⇒ 不知道跑哪几门课。\n"
            "  ① 填 CFG.course（可以多门，列表按顺序串行）；\n"
            "  ② 或把 auto_discover 打开（缺省 True）⇒ 云机向 hub 问清单。"
        )
    log("CFG.course 留空 ⇒ 向 hub 问任务清单（plan/offline-task-discovery）")
    return _run_auto(cfg, creds, log, keepalive_stop)


def _redact(argv: list[str]) -> list[str]:
    """日志用的 argv（token 只走文件，这里只是防御性地不打印任何 token 形参）。"""
    out: list[str] = []
    skip = False
    for a in argv:
        if skip:
            out.append("***")
            skip = False
            continue
        out.append(a)
        skip = a in ("--hub-token", "--hub-lease")
    return out
