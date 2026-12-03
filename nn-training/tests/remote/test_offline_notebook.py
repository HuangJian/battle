"""tests/remote/test_offline_notebook.py —— `ipynb/battle.offline.ipynb` 的接线与口径守卫。

notebook 不 import 仓库代码：它先从 GitHub raw 拉 `remote/offline_boot.py`，拉不到就用
**任务包里的 `code.zip`** 引导（同 commit 的源码）。于是「cell 里那份 CFG / 凭据时序 /
引导来源」都没有类型系统兜着，会静默漂移——这个文件就是那份兜底。

守的都是**会静默出事**的那几处：

  1. CFG 的键名与 `offline_boot.run` 读的键名（少一个 ⇒ 用户填了没用、或悄悄用缺省值）；
  2. `code.zip` 这个名字在 cell 里硬编码了一份（离线引导靠它）——必须与 `CODE_NAME` 同步；
  3. 凭据必须在**任何网络/代理改动之前**读完（2026-09-17 Kaggle 事故的时序约束）；
  4. 长任务日志落文件（AGENTS §16.2）与 `live_backfeed` 缺省 = 实时回传（用户口径）。
"""

from __future__ import annotations

import json
from pathlib import Path

import pytest

from remote import offline_boot

NN = Path(__file__).resolve().parents[2]
NB = NN / "ipynb" / "battle.offline.ipynb"

#: `run()` 会读的 CFG 键（缺一个就是「用户填了也不生效」）。
CFG_KEYS = (
    "course",
    "hub_token",
    "hub_ip",
    "hub_port",
    "hub_url",
    "ts_authkey",
    "task_zip",
    "force_pack",
    "wait_pack_sec",
    "prompt_upload",
    "hub_tries",
    "auto_discover",
    "queue_mode",
    "queue_poll_sec",
    "idle_wait_sec",
    "idle_wait_terminal_sec",
    "session_budget_sec",
    "live_backfeed",
    "device",
    "threads",
    "max_iters",
    "budget_sec",
    "eval_on_cloud",
    "eval_slots",
    "eval_game_timeout_sec",
    "rollout_workers",
    # ★ 2026-10-24：高配云机的训练侧放大（缺省 1.0 = 任务包/课程原样）。
    "sample_mult",
    "epoch_mult",
    "work_dir",
    "download_dir",
    "repo_url",
    "branch",
    # ★ push 模式（2026-10-23，plan/push-mode-notebooks W4）：服务端/隧道/注册/自取代码。
    "mode",
    "registry_url",
    "push_port",
    "push_token",
    "cloudflared_path",
    "node_id",
    "label",
    "code_wait_sec",
)


def _quiet(_msg: str) -> None:
    pass


def notebook_cells(path: Path, kind: str | None = None) -> list[str]:
    nb = json.loads(path.read_text(encoding="utf-8"))
    out: list[str] = []
    for cell in nb["cells"]:
        if kind is not None and cell.get("cell_type") != kind:
            continue
        src = cell.get("source", "")
        out.append("".join(src) if isinstance(src, list) else str(src))
    return out


@pytest.fixture(scope="module")
def cell() -> str:
    hits = [t for t in notebook_cells(NB, "code") if "_run(CFG" in t]
    assert len(hits) == 1, f"期望恰好 1 个含引导调用的 code cell，实际 {len(hits)}"
    return hits[0]


def test_notebook_is_valid_and_has_one_boot_cell(cell: str) -> None:
    nb = json.loads(NB.read_text(encoding="utf-8"))
    assert nb["nbformat"] == 4
    assert nb["metadata"]["colab"]["name"] == NB.name
    assert "_run(CFG, _log, _secret, _keepalive_stop)" in cell
    assert "raise SystemExit(_rc)" in cell, "cell 末尾要把 rc 交给 SystemExit（收尾语义）"


@pytest.mark.parametrize("key", CFG_KEYS)
def test_cfg_exposes_every_key_the_runtime_reads(key: str, cell: str) -> None:
    assert f'"{key}"' in cell, f"CFG 少了 {key}（runtime 读它，用户却看不到/改不了）"


def test_live_backfeed_defaults_to_on(cell: str) -> None:
    assert '"live_backfeed": True' in cell, "缺省必须是实时回传（用户口径）"
    assert 'cfg.get("live_backfeed", True)' in Path(offline_boot.__file__).read_text(encoding="utf-8"), (
        "runtime 侧的缺省与 notebook 不一致 —— 两条路默认行为会分叉"
    )


def test_eval_on_cloud_defaults_to_on_in_both_places(cell: str) -> None:
    """T7（plan/auto-offline-handoff U5）：默认 **true**，且 ipynb 与 runtime 兜底**同值**。

    只改一处会让「非 notebook 调用方」与 notebook 行为分叉—— 这类不一致最难查
    （改动前两处都是 false）。
    """
    assert '"eval_on_cloud": True' in cell
    src = Path(offline_boot.__file__).read_text(encoding="utf-8")
    assert 'cfg.get("eval_on_cloud", True)' in src
    assert 'cfg.get("eval_on_cloud", False)' not in src


def test_cell_knows_the_code_zip_name(cell: str) -> None:
    """离线引导要从包里取代码：这个名字在 cell 里硬编码了一份，改名必须两边一起改。"""
    assert f'"{offline_boot.CODE_NAME}"' in cell, (
        f"cell 里找不到 {offline_boot.CODE_NAME} —— 重命名后离线引导会静默失效"
    )
    assert "_load_boot_from_pack" in cell and "sys.path.insert" in cell


def test_push_mode_takes_code_before_the_pull_bootstrap(cell: str) -> None:
    """push 要**完整仓库代码**（4 个引导文件不够）⇒ 取代码必须早于 `_load_boot`。

    判据用 `index`/`count` 而不是子串成员：顺序本身才是契约（反过来会先装一份只有
    `offline_boot` 的引导目录，再 import `remote.offline_push` 就会 ImportError）。
    """
    assert cell.count("from remote.offline_push import run_push") == 1
    assert cell.index("_ensure_push_code(_log)") < cell.index("_boot = _load_boot(_log)")
    assert cell.index('"mode": "pull"') > 0, "缺省必须仍是 pull（旧行为逐字不变）"


def test_markdown_documents_the_push_mode() -> None:
    """用户看的那一页必须能自己解释 `mode=push`（否则这个开关只存在于代码里）。"""
    md = "\n".join(notebook_cells(NB, "markdown"))
    assert md.index('CFG.mode = "push"') > 0
    assert md.index("kind=offline_push") > 0


def test_credentials_are_read_before_any_network_change() -> None:
    """凭据 → 取包 → （必要时才）tailscale：顺序反了就会「够不着平台 Secrets」。

    静态一半：`run()` 里 `creds = {` 必须早于真正会碰网络的那一步；而 tailscale 只在
    `obtain_pack` 内部按**传进去的** creds 起（它拿不到别处的凭据 ⇒ 不可能抢在前面）。

    2026-09-22（多课程）：取包与网络动作都搬进了逐课的 `run_one_course`，所以判据是
    「`run()` 读完凭据之后才调 `run_one_course`，而 `obtain_pack` 只在 `run_one_course` 里」。
    2026-09-25（清单/队列）：`run()` 把两个循环拆成 `_run_batch` / `_run_auto`（都在同一
    文件、都**只**通过参数拿凭据）⇒ 判据跟着搬：`run()` 里 `creds = {` 必须早于调它们俩，
    而 `run_one_course(` 只出现在 `_run_batch` 里。
    """
    src = Path(offline_boot.__file__).read_text(encoding="utf-8")
    body = src[src.index("def run(") :]
    body = body[: body.index("\ndef ")]  # run() 的函数体（下一个顶层 def 之前）
    # 2026-11-28（P0-8）：`run` 里的批执行走端口对象（`BOOT.run_batch(`），判据按被调名认。
    for call in ("run_batch(", "_run_auto("):
        assert body.index("creds = {") < body.index(call), (
            f"{call} 是碰网络的下一步，必须晚于凭据读取（2026-09-17 Kaggle 事故的时序约束）"
        )
    assert "run_one_course(" not in body, "取包那一步住在 _run_batch 里（别在 run() 里绕过凭据顺序）"
    batch = src[src.index("def _run_batch(") :]
    batch = batch[: batch.index("\ndef ")]
    assert "spec: BatchRunSpec" in batch[:400], "_run_batch 必须收下已读好的凭据"
    # 2026-11-26：逐课 RL 腿搬进 `_run_batch_rl`（同一文件、只从 spec 拿 creds）——
    # 时序判据跟着接缝走：真正调 `run_one_course` 的地方必须收 `creds: dict`。
    rl = src[src.index("class BatchRlAsk(") :]
    rl = rl[: rl.index("\ndef ")]
    assert "creds: dict" in rl, "BatchRlAsk 必须带 creds 字段（别让每条腿自己去读）"
    rl_fn = src[src.index("def _run_batch_rl(") :]
    rl_fn = rl_fn[: rl_fn.index("\ndef ")]
    # 2026-12-03（P0-8）：逐课腿是端口对象 `(BOOT.run_one_course or run_one_course)(…)`，
    # 判据按被调名认（同上一条 `BOOT.run_batch(`）。
    assert rl_fn.index("spec.creds") < rl_fn.index("BOOT.run_one_course"), (
        "_run_batch_rl 必须从 spec 拿已读好的凭据，再调 run_one_course"
    )
    assert "creds: dict" in src[src.index("def _run_auto(") :][:400], "_run_auto 同上"
    per_course = src[src.index("def run_one_course(") :]
    assert "spec: CourseRunSpec" in per_course[:400], "run_one_course 必须收下已读好的凭据"
    # P0-3 把这些参收进旋钮袋：袋里必须真有 `creds` 字段（否则凭据得从别处摸）。
    for cls in ("class BatchRunSpec(", "class CourseRunSpec("):
        assert "creds: dict" in src[src.index(cls) :][:600], f"{cls} 必须带 creds 字段"
    # 2026-11-18（长函数存量）：取包那一段搬进同文件的 `_choose_pack`（只从 ctx 拿凭据），
    # 时序判据跟着搬：`obtain_pack` 仍只出现在一个收 `creds` 的地方。
    per_pack = src[src.index("def _choose_pack(") :]
    per_pack = per_pack[: per_pack.index("\ndef ")]
    assert "pack = (BOOT.obtain_pack or obtain_pack)(" in per_pack
    sig = src[src.index("def obtain_pack(") : src.index("def obtain_pack(") + 200]
    assert "creds: dict" in sig, "obtain_pack 必须收下已读好的凭据，而不是自己去读"


def test_run_reads_secrets_first_at_runtime(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    """行为版守卫（比数行号硬）：四个 secret 先读完，然后才轮到取包。

    `HUB_URL`（2026-11-20）与 `HUB_IP` 同一类：必须在任何网络改动**之前**读，否则 userspace
    引导把平台代理改掉后 Secrets 就够不着了（2026-09-17 Kaggle 事故）。
    """
    order: list[str] = []

    def spy_secret(key: str, cfg_val: str = "") -> str:
        order.append(f"secret:{key}")
        return "tok" if key == "HUB_TOKEN" else ""

    def spy_obtain(cfg: dict, creds: dict, log, work, stop=None, **kw):
        order.append("obtain_pack")
        assert creds["HUB_TOKEN"] == "tok", "取包时凭据还没就绪 —— 时序反了"
        raise SystemExit("stop-here")

    monkeypatch.setattr(offline_boot, "obtain_pack", spy_obtain)
    with pytest.raises(SystemExit, match="stop-here"):
        offline_boot.run({"course": "c5-gae", "work_dir": str(tmp_path)}, _quiet, spy_secret)
    assert order == [
        "secret:HUB_TOKEN",
        "secret:HUB_URL",
        "secret:HUB_IP",
        "secret:TS_AUTHKEY",
        "obtain_pack",
    ]


def test_run_requires_a_course(tmp_path: Path) -> None:
    """`CFG.course` 空且拿不到清单 ⇒ 响亮拒（文案点名 `course`）。

    `work_dir` 是**必填**，不是凑数：`run()` 空 course 会落到 `_run_auto`，而 `_run_auto`
    在取清单**之前**就调 `worker_id_of(_queue_work_dir(cfg))`；cfg 里没有 `work_dir` /
    `download_dir` 时，`download_dir()` 回落到 `Path.cwd()` ⇒ 把 `.worker-id` 扔进
    **跑 pytest 的那个目录**（仓根与 `nn-training/` 下都实测出现过 `battle-offline/.worker-id`
    这个垃圾，2026-10-08 还连带被提交进库）。给个 `tmp_path` 就把落点关进临时目录。
    """
    with pytest.raises(SystemExit, match="course"):
        offline_boot.run({"work_dir": str(tmp_path)}, _quiet, lambda k, v="": "")


def test_long_task_logging_is_wired(cell: str) -> None:
    """长任务输出必须落文件（Kaggle 会话被回收时 cell 输出会连着丢）。"""
    assert "battle-offline.log" in cell
    assert '"/kaggle/working/battle-offline.log"' in cell
    assert "with open(_LOG_FILE, \"a\", encoding=\"utf-8\")" in cell


def test_boot_modules_are_fetched_by_name_and_exist(cell: str) -> None:
    # 引导文件集（S5 第十四刀 +）：交付面兄弟文件 `offline_deliverable.py` 也在这个名单里
    # （`offline_boot` 惰性装载它；名单缺它 ⇒ 交付格会响亮 ImportError）。
    # 2026-10-22：`land_provider.py`（整份提供者）同规——名单缺它 ⇒ 一键包退回旧行为（一行说明）。
    for name in ("offline_boot.py", "tailscale_boot.py", "offline_deliverable.py", "land_provider.py"):
        assert f'"{name}"' in cell, f"cell 没拉 {name}"
        assert (NN / "remote" / name).is_file(), f"cell 要拉 {name}，仓库里却没有"


def test_markdown_documents_cloud_eval_and_resume() -> None:
    """说明面必须看得见这两个开关（用户找不到的旋钮 = 不存在的旋钮）。"""
    md = "\n".join(notebook_cells(NB, "markdown"))
    assert "eval_on_cloud" in md, "云机评估开关要在说明书里"
    # 排程语义必须写明（2026-09-25 云机卡死）：rollout 与评估**都吃 CPU** ⇒ 真交替
    assert "都吃 CPU" in md and "收线后才开下一轮 rollout" in md, "交替语义要写清（旧文案「与下一轮 PPO 并行」已被事故推翻）"
    assert "续跑" in md and "同轮齐全" in md
    # 并发口径：rollout 与 eval **同一个公式**（交替跑才互不预留）——说明书与代码里必须一致
    assert "rollout_workers" in md, "rollout 并发旋钮要在说明书里（它覆盖计划里的导出机规模）"
    assert "max(CPU−2, CPU×0.8)" in md, "并发口径要写出公式（预留 4→2 后为 max(CPU−2, CPU×0.8)；更老口径「扣掉 rollout 再卡 64」已废）"


def test_markdown_names_the_secrets_and_both_bootstrap_paths() -> None:
    md = "\n".join(notebook_cells(NB, "markdown"))
    for s in ("HUB_TOKEN", "HUB_IP", "TS_AUTHKEY"):
        assert s in md, f"说明里没提 {s} —— 用户找不到这个键"
    assert "task-<课>.zip" in md and "Add Data" in md and "导入产物" in md
    assert "live_backfeed" in md, "回传开关要在说明里可见（它是「怎么把结果拿回来」的分叉点）"


def test_boot_loader_refreshes_every_session_and_reports_the_revision() -> None:
    """引导模块**每次会话都刷新**，并把实际加载的那份的 sha12 打进日志。

    2026-09-22 事故：旧实现是「有缓存先用缓存」（`/tmp/battle-boot`）+ 日志只打 branch
    ⇒ **同一个 kernel 里跑过一次旧代码之后，后续每次 Run 都还在跑那份旧的**，而日志看不出
    来；实测症状是多课程 `CFG.course` 列表被旧 `offline_boot` 当成一门课名（拼出
    `['x20-demo-mix', ...]` 这种目录名、去找一个不存在的任务包）。
    """
    cell = "\n".join(notebook_cells(NB, "code"))
    assert "hashlib" in cell, "要算 sha12 就必须 import hashlib"
    assert "已刷新" in cell, "拉到最新时必须明说刷新了（否则看不出缓存新旧）"
    assert "@ sha12=" in cell, "加载日志必须带**实际加载那份**的 sha12（branch 不足以区分新旧）"
    assert "用上一份缓存继续" in cell, "回落到缓存必须响亮说明（不能静默用旧版）"
    assert ".replace(_dst)" in cell, "写回要用原子替换（半截写入不得留下坏模块）"
    # ★ 2026-09-25 真机事故：只换磁盘文件挡不住「同 kernel 的第二次 Run」——`import` 会命中
    #   `sys.modules` 里上一次加载的旧模块（内存跑旧代码、日志 sha 打磁盘新版）。必须先摘再导。
    assert "sys.modules.pop" in cell, "刷新后必须先摘 sys.modules 里的旧引导模块，否则 import 命中缓存"
    assert cell.index("sys.modules.pop") < cell.index("import offline_boot"), "顺序：先摘再导"
    assert "BOOT_SELF" in cell, "加载日志要带内存指纹（磁盘 sha 区分不出内存里那份的新旧）"
    assert "_branch.txt" not in cell, "旧的「按分支名失效」缓存策略已退役（它不挡同分支的新旧）"


def test_notebook_has_a_mid_run_package_cell() -> None:
    """底部那格「中途取回」（用户口径 2026-09-23）：跑到一半也能把产物交回控制台。

    守三件事：① 它**恰有一格**且不含引导调用（引导 cell 的唯一性靠 `_run(CFG` 判定，
    多一个含它的 cell 会让那份 fixture 直接报错）；② 它走 runtime 的入口
    （产物根的推导、两态判据表、命名都在那里一份，cell 不许自己拼一份）；③ 名字与下一步
    写明 —— 控制台靠文件名/包内 `IMPORT_META` 对账课程，而人需要知道去哪里下载。

    2026-10-17（`plan/offline-backfeed-resilience` §5）：从 `package_partial`（只挑一个包：
    全量包优先，否则最新一轮）改成 `package_pending`（**整段**：全部轮次 + 两账本 + 三件）
    —— 现场要 27 轮/200 轮时前者拿不到整体，只能手工 zip 抽屉。
    """
    hits = [t for t in notebook_cells(NB, "code") if "package_pending" in t]
    assert len(hits) == 1, f"期望恰好 1 个中途取回 cell，实际 {len(hits)}"
    pack = hits[0]
    assert "_run(CFG" not in pack, "中途取回 cell 不得含引导调用（会破坏引导 cell 的唯一性）"
    # 2026-10-22（`plan/offline-full-weights-backup` §7-Q5）：入口改成 `package_pending_full`——
    # 打包本体仍是交付面那一份（定义唯一），`offline_boot` 只把**整份提供者**绑上去（落地器是
    # L2，而交付面是 L0，不能反向 import）。
    assert "_ob.package_pending_full(CFG, _log)" in pack, "必须调 runtime 的一键包入口（单一实现）"
    assert "导入产物" in pack, "要说清下一步是把包上传到控制台「导入产物」"
    assert "deliver-<课>.zip" in pack, "要写明产出的名字（收官那支与老习惯一致）"
    assert "deliver-<课>@<run>-it<N>.zip" in pack, "中途包是附注名（多 run 不互盖）——要写明"
    assert "artifacts.zip" in pack, "要说清两种状态里装的是什么（收官 = 全量包副本）"
    assert "_IS_COLAB" in pack, "Colab 上要直接触发下载（否则人得自己去文件树里找）"


def test_markdown_documents_the_hub_retry_cap_and_kaggle_tailscale_skip() -> None:
    """两个新口径必须在说明书里可见（用户找不到的旋钮 = 不存在的旋钮）。

    2026-09-23 用户点名的两条：① hub 取包重试满 N 轮就转「等上传」；② 检测到 Kaggle
    就跳过全部 tailscale 步骤。以及底部那格「中途取回」。
    """
    md = "\n".join(notebook_cells(NB, "markdown"))
    assert "hub_tries" in md, "重试上限的旋钮要在说明书里（不然用户只能去读代码）"
    assert "等上传" in md and "不再轮询 hub" in md, "切换后的行为要写明（否则看起来像挂了）"
    assert "Kaggle" in md and "Tailscale" in md and "会被忽略" in md, (
        "Kaggle 上跳过 tailscale 这条要写明（否则人会先去填 HUB_IP/TS_AUTHKEY 白忙）"
    )
    # 2026-10-17：那格从「挑一个包（LATEST.zip）」改成「打整段」（全部轮次 + 两账本 + 三件），
    # 说明书要跟着说成两态（收官 = artifacts.zip 副本 / 中途 = 附注名）。
    assert "中途取回" in md and "整段" in md, "中途取回那格要在说明书里指出（且说清它打的是整段）"
    assert "artifacts.zip" in md and "@<run>-it<N>" in md, "两种状态的名字/内容都要写明"


def test_cell_has_no_key_material_or_hardcoded_course() -> None:
    text = "\n".join(notebook_cells(NB))
    # 空串 = 单课程老写法；空列表 = 多课程（用户 2026-09-22：course 要支持多门课）
    assert '"course": ""' in text or '"course": []' in text, (
        "CFG.course 必须是空值让用户填（不许预置某门课）"
    )
    for key in ("hub_token", "ts_authkey", "hub_ip"):
        assert f'"{key}": ""' in text, f"{key} 不该预置值（凭据走 Secret / 现场填）"


def test_keepalive_stop_is_a_session_singleton(cell: str) -> None:
    """★ 2026-10-07：同 kernel 重跑本 cell 不得**新建** Event —— 旧保活线程持有旧 Event
    就永远收不到 `set()`（现场：两串 alive 分钟数交替递增，其中一个所属的 `_run` 早已退出）。"""
    assert 'if "_keepalive_stop" not in globals():' in cell, "保活 Event 必须是模块级单例"
    assert "_keepalive_stop.clear()" in cell, (
        "重跑前必须复位（上一轮收工若已 set()，新线程会立刻退出）"
    )
    guard = cell.index('if "_keepalive_stop" not in globals():')
    assert cell.index("_keepalive_stop = threading.Event()") > guard, (
        "Event 的赋值必须在 globals 守卫内（裸赋值会换掉旧线程看的那个对象）"
    )


def test_keepalive_thread_not_duplicated(cell: str) -> None:
    """★ 2026-10-07：起保活线程前必须先去重（同名线程还活着就别再起一个）。"""
    assert 't.name == "keepalive"' in cell and "threading.enumerate()" in cell, (
        "起保活线程前要按 name + is_alive 去重"
    )
    assert cell.index("threading.enumerate()") < cell.rindex('name="keepalive"')


def test_keepalive_stop_is_set_on_exit(cell: str) -> None:
    """★ 2026-10-07：收工必须 `_keepalive_stop.set()`，且要在 **finally** 里。

    为什么停在这一层而不是 `_run_auto`：两条路（自动队列 `_run_auto` 与 `CFG.course` 点名
    直调 `_run_batch`）都只经过 notebook 这一层 ⇒ 只有它能一次盖全；`_run_auto` 的 return
    收敛盖不住点名路。
    """
    assert "_keepalive_stop.set()" in cell, "收工必须停保活（否则 kernel 一直报到会话被回收）"
    assert cell.index("_keepalive_stop.set()") > cell.rindex("finally:"), (
        "停保活要在 finally 里（异常路径也要停）"
    )


def test_shutdown_kernel_switch_is_off_by_default(cell: str) -> None:
    """★ 2026-10-07：结束 kernel 是不可逆的外部动作 ⇒ 默认关（cell 2 中途取回依赖同一 kernel）。"""
    assert '"shutdown_kernel_on_exit": False' in cell, "缺省必须 False"


def test_kernel_exit_uses_os_exit_not_sys_exit(cell: str) -> None:
    """★ 2026-10-07：cell 里 `sys.exit()` 只抛 SystemExit（kernel 不死、TPU 照烧）⇒ 必须 `os._exit`。"""
    assert "os._exit(" in cell, "结束 kernel 必须 os._exit（sys.exit 在 cell 里杀不掉 kernel）"
    assert "sys.exit(0)" not in cell, "别用 sys.exit(0) 当「结束 kernel」（它在 cell 里无效）"
