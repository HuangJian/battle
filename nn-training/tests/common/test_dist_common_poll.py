"""test_dist_common_poll.py — _poll_result 放弃语义回归（竞速收尾洞修复，2026-09-06）。

场景：fetch_task 的竞速输家副本在 all_settled 置位后必须立即放弃轮询——实测输家副本
在慢节点上跑完注定被丢弃的局，拖住 PPO job 发布 4.5 分钟（trainer 等 slow-node）。
"""

import threading
import time
import urllib.parse

import pytest

import common.distribution
import common.task_client
import common.weights_client
from tests.helpers import source_scan


def _set(monkeypatch, target, **over) -> None:
    """按名批量换模块属性（P0-8 第一百零三刀）。

    本文件的 patch 面全是公开模块级注入点（`node_request` / `post_weights` /
    `POLL_MIN_BUDGET_SEC` / `time.sleep`），散写只是把 G21 存量撑大。
    """
    for name, value in over.items():
        monkeypatch.setattr(target, name, value)


def test_poll_result_abandon_fires_immediately(monkeypatch) -> None:
    """abandon_event 置位后必须立刻抛出放弃异常，不得继续轮询到 budget 耗尽。"""

    def fake_request(url: str, auth_key: str, timeout: float = 30.0, **kw):
        # sleep-ok: 夹具模拟的工作量：每次 HTTP 往返的耗时
        time.sleep(0.4)
        return 202, b'{"status": "running"}'

    _set(monkeypatch, common.distribution, node_request=fake_request)
    _set(monkeypatch, common.task_client.time, sleep=lambda _s: None)

    # 0.9 → 0.25（2026-09-29，§43）：判据是「**置位后立刻**放弃、不是等 budget（600s）耗尽」——
    # 定时器值只决定这个事件何时发生；而 `fake_request` 每趟 0.4s ⇒ 放弃最多晚一趟被看到。
    ev = threading.Event()
    threading.Timer(0.25, ev.set).start()
    t0 = time.monotonic()
    with pytest.raises(common.distribution.DistError) as ei:
        common.task_client._poll_result(
            "http://node",
            "tok",
            {"iterId": "r.1", "stage": 0, "seed": 1},
            budget=600.0,
            poll_s=0.2,
            abandon_event=ev,
        )
    dt = time.monotonic() - t0
    assert "abandoned" in str(ei.value)
    # timing-ok: 上界兜底（放弃应在 ~0.5s = 定时器 0.25 + 一趟假请求 0.4 的下一轮，5s 只挡挂起）
    assert dt < 5.0, f"放弃应在 ~0.5s 内发生，实际 {dt:.1f}s（budget=600 远未耗尽）"


def test_poll_result_no_abandon_keeps_polling(monkeypatch) -> None:
    """未置位时行为不变：持续轮询直到 budget 耗尽抛 deadline exceeded。"""

    def fake_request(url: str, auth_key: str, timeout: float = 30.0, **kw):
        return 202, b'{"status": "running"}'

    _set(monkeypatch, common.distribution, node_request=fake_request)
    _set(monkeypatch, common.task_client.time, sleep=lambda _s: None)

    # 预算地板调成毫秒级（2026-09-29，§43）：生产地板（1.0s）是「防住预算小到没意义的调用」，
    # 而本用例要验的是「预算耗尽 + deadline exceeded」这条**形状**，与预算绝对长度无关。
    # 不调时本用例就是「空转跑满 1s」（sleep 被打桩 ⇒ 还是满核忙等，并行下是真伤害）。
    _set(monkeypatch, common.task_client, POLL_MIN_BUDGET_SEC=0.05)
    with pytest.raises(common.distribution.DistError) as ei:
        common.task_client._poll_result(
            "http://node",
            "tok",
            {"iterId": "r.1", "stage": 0, "seed": 1},
            budget=0.05,
            poll_s=0.02,
        )
    assert "deadline exceeded" in str(ei.value)


def test_poll_query_params_include_option_wver() -> None:
    """P′-4c 集群 gate/rollout：optionWver 必须进轮询键（提交端 taskKey 含 :ow）。"""
    q = common.task_client.poll_query_params(
        {"iterId": "r.1", "stage": 2000, "seed": 1, "optionWver": "abcd"}
    )
    assert q["optionWver"] == "abcd"
    assert (
        common.task_client.poll_query_params(
            {"iterId": "r.1", "stage": 2000, "seed": 1}
        ).get("optionWver")
        is None
    )


def test_poll_result_forwards_v6_label_mode(monkeypatch) -> None:
    """v6 BC 的 labelMode 必须进轮询键：提交端 taskKey 含它，漏传 = async 永远 404。"""
    seen: list[str] = []

    def fake_request(url: str, auth_key: str, timeout: float = 30.0, **kw):
        seen.append(url)
        return 202, b'{"status": "running"}'

    _set(monkeypatch, common.distribution, node_request=fake_request)
    _set(monkeypatch, common.task_client, POLL_MIN_BUDGET_SEC=0.01)
    _set(monkeypatch, common.task_client.time, sleep=lambda _s: None)
    with pytest.raises(common.distribution.DistError, match="deadline exceeded"):
        common.task_client._poll_result(
            "http://node",
            "tok",
            {"iterId": "r.1", "stage": 0, "seed": 1, "labelMode": "argmax"},
            budget=0.01,
            poll_s=0.01,
        )
    assert seen
    query = urllib.parse.parse_qs(urllib.parse.urlsplit(seen[0]).query)
    assert query["labelMode"] == ["argmax"]


def _fetch(url: str = "http://node") -> dict:
    m, _ = common.task_client.fetch_task(
        common.task_client.FetchTaskSpec(
            url=url,
            auth_key="tok",
            iter_id="r.1",
            wver="w",
            stage=2000,
            seed=1,
            max_ticks=100,
            difficulty="hard",
            timeout=1.0,
            mode="eval",
        )
    )
    return m


def test_fetch_task_marks_transport_reset_transient(monkeypatch) -> None:
    """连接被重置（WinError 10054）必须标 transient —— 调度侧据此背压而非熔断节点。"""

    def boom(*a, **k):
        raise ConnectionResetError(10054, "An existing connection was forcibly closed")

    _set(monkeypatch, common.distribution, node_request=boom)
    with pytest.raises(common.distribution.DistError) as ei:
        _fetch()
    assert ei.value.transient is True
    assert "task fetch failed" in ei.value.reason


def test_fetch_task_marks_5xx_and_429_transient_but_not_4xx(monkeypatch) -> None:
    """5xx/429 = 节点忙/抖动（transient）；409/404 = 语义错误（不重试背压）。"""
    import urllib.error

    def http(code: int):
        def boom(url, auth_key, timeout=30.0, **kw):
            raise urllib.error.HTTPError(url, code, "err", None, None)  # ty: ignore[invalid-argument-type]

        return boom

    for code in (503, 429, 502):
        _set(monkeypatch, common.distribution, node_request=http(code))
        with pytest.raises(common.distribution.DistError) as ei:
            _fetch()
        assert ei.value.status == code and ei.value.transient is True, code
    for code in (409, 404):
        _set(monkeypatch, common.distribution, node_request=http(code))
        with pytest.raises(common.distribution.DistError) as ei:
            _fetch()
        assert ei.value.status == code and ei.value.transient is False, code


def test_transient_judgement_single_source_delegated() -> None:
    """背压/瞬断判据：单一实现在 common.distribution，B 层薄转发（A/C 层直调同一实现）。"""
    from trainer.batch_eval import is_transient_error as be_is_transient

    assert be_is_transient(common.distribution.DistError(0, "busy")) is True
    assert be_is_transient(ConnectionResetError(10054, "x")) is True
    assert be_is_transient(common.distribution.DistError(409, "wver not cached")) is False
    assert be_is_transient(common.distribution.DistError(0, "validate: wver mismatch")) is False
    for probe in (
        common.distribution.DistError(0, "busy"),
        common.distribution.DistError(502, ""),
        common.distribution.DistError(409, "x"),
        TimeoutError("read timed out"),
    ):
        assert be_is_transient(probe) == common.distribution.is_transient_error(probe), probe


def test_transient_classification_table() -> None:
    """分类表：隧道/背压/瞬断 = True；409 wver-not-cached 与确定性失败 = False。"""
    it = common.distribution.is_transient_error
    for code in (408, 425, 429, 500, 502, 503, 504):
        assert it(common.distribution.DistError(code, "")) is True, code
    for code in (400, 404, 409, 422):
        assert it(common.distribution.DistError(code, "")) is False, code
    assert it(common.distribution.DistError(0, "busy")) is True
    assert it(common.distribution.DistError(0, "node busy: slot saturated")) is True
    assert it(ConnectionResetError(10054, "forcibly closed")) is True
    assert it(common.distribution.DistError(0, "validate: wver mismatch")) is False
    assert it(ValueError("corrupt container")) is False


def test_task_lost_classification_table() -> None:
    """F1 判据表：只有「404 ∧ 文案带 TASK_LOST_MARKER」才算取包丢失。

    裸 404（路径写错之类客户端 bug）必须继续响亮失败——把它当成「节点重启」会把真实
    客户端 bug 静默成无限回队。
    """
    tl = common.task_client.is_task_lost_error
    marker = common.task_client.TASK_LOST_MARKER
    assert marker == "task lost on node"  # 与 _poll_result 的文案同源
    assert tl(common.distribution.DistError(404, f"{marker} (restart/purge): {{}}")) is True
    assert tl(common.distribution.DistError(404, "not found")) is False
    assert tl(common.distribution.DistError(404, "")) is False
    assert tl(common.distribution.DistError(503, marker)) is False  # 状态不对
    assert tl(common.distribution.DistError(409, "wver not cached here")) is False
    assert tl(ConnectionResetError(10054, "x")) is False
    assert tl(ValueError("corrupt container")) is False
    # 与瞬断**分开**：处置不同（回队重跑 vs 背压退避），404 不属背压分类
    assert (
        common.distribution.is_transient_error(common.distribution.DistError(404, marker)) is False
    )


def test_forget_weights_node_scope() -> None:
    """账本摘除范围：给 kind 时只摘那条腿，缺省摘该节点全部 kind，不误伤别的节点。"""
    common.distribution.weights_push_cache_reset()
    common.distribution.note_weights_pushed("w1", "a97", kind="rollout")
    common.distribution.note_weights_pushed("w1", "a97", kind="eval")
    common.distribution.note_weights_pushed("w1", "mac", kind="rollout")
    common.distribution.note_weights_pushed("w1", "a97", kind="rollout")  # 幂等

    assert common.distribution.forget_weights_node("a97", kind="rollout") == 1
    assert common.distribution.weights_already_pushed("w1", "a97", kind="rollout") is False
    assert common.distribution.weights_already_pushed("w1", "a97", kind="eval") is True
    assert common.distribution.weights_already_pushed("w1", "mac", kind="rollout") is True
    assert common.distribution.forget_weights_node("a97") == 1  # 缺省 = 全 kind
    assert common.distribution.weights_already_pushed("w1", "a97", kind="eval") is False
    assert common.distribution.forget_weights_node("a97") == 0  # 再摘一次 = 0 条
    assert common.distribution.forget_weights_node("") == 0  # 空 id 不炸


def test_refresh_weights_reposts_and_forgets_cache(monkeypatch) -> None:
    """409 自愈：清 reuse 缓存 → 就地重发 → 重新入账（同一节点继续用）。"""
    common.distribution.weights_push_cache_reset()
    node = {"id": "a97", "url": "http://node-a97", "key": "k"}
    seen: list[tuple] = []

    def ok_post(spec):
        seen.append((spec.url, spec.auth_key, spec.iter_id, spec.sha, spec.kind))
        return "purged"

    _set(monkeypatch, common.weights_client, post_weights=ok_post)
    common.distribution.note_weights_pushed("w1", "a97")  # 脏缓存：客户端以为节点还持有
    assert common.distribution.weights_already_pushed("w1", "a97") is True

    logs: list[str] = []
    assert (
        common.weights_client.refresh_weights(
            common.weights_client.RefreshWeightsSpec(
                node=node,
                iter_id="it1",
                wver="w1",
                weights_bytes=b"{}",
                kind="rollout",
                log=logs.append,
            )
        )
        is True
    )
    assert seen == [("http://node-a97", "k", "it1", "w1", "rollout")]
    assert common.distribution.weights_already_pushed("w1", "a97") is True  # 重发成功 ⇒ 重新入账
    assert logs and "wver not cached" in logs[0]


def test_refresh_weights_failure_stays_cold(monkeypatch) -> None:
    """重发也失败 ⇒ 返回 False（调用方按真失败处理）且缓存必须保持清空。"""
    common.distribution.weights_push_cache_reset()
    node = {"id": "a97", "url": "http://node-a97", "authKey": "k2"}  # authKey 兼容键
    seen: list[str] = []

    def boom(spec):
        seen.append(spec.auth_key)
        raise common.distribution.DistError(503, "busy")

    _set(monkeypatch, common.weights_client, post_weights=boom)
    common.distribution.note_weights_pushed("w1", "a97")
    logs: list[str] = []
    assert (
        common.weights_client.refresh_weights(
            common.weights_client.RefreshWeightsSpec(
                node=node, iter_id="it1", wver="w1", weights_bytes=b"{}", log=logs.append
            )
        )
        is False
    )
    assert seen == ["k2"]
    assert common.distribution.weights_already_pushed("w1", "a97") is False  # 下次必须重新握手
    assert logs and "重发失败" in logs[0]


def test_transient_judgement_defined_once_and_wired() -> None:
    """源码级守卫：判据只有一份实现，A/C 层真的接线（409 自愈也不得各写一套）。

    2026-09-25（S25/B1）：B 层那份**薄转发**随「批语料规划 + 判据/门」出包搬到了
    `biz/batch_plan.py`（原住 `trainer/batch_eval.py`）。本守卫因此不再写死文件名（写死的路径
    下一次搬家就会**静默失效**），改成两条与位置无关的东西：
      ① 非 `common.distribution` 的同名定义**恰好一个**，且它必须是**纯转发**（判据不得复制回来）；
      ② `trainer.batch_eval` 仍拿得到**同一对象**（门面再导出）—— 按 ① 找到的那个模块比 `is`。
    """
    import ast
    import importlib
    from pathlib import Path

    root = Path(__file__).resolve().parents[2]

    def definers_of(name: str) -> list[str]:
        """定义者的**基名**列表（`path.name`）—— 断言比的就是基名，不是相对路径。"""
        found = []
        # 扫描面 = `common.distribution` + **两棵业务树**（`trainer/` 编排 + `biz/` 纯逻辑，
        # 2026-09-30 刀 4）：只扫 `trainer/` 的话，B 层的同名转发若随家族搬进 `biz/`，
        # 「同名定义恰好一份」这条判据会静默少扫。
        for path in [
            root / "common/distribution.py",
            root / "common/task_client.py",
            *source_scan.logic_py_files(str(root)),
        ]:
            # 廉价预筛：`def <name>` 的 FunctionDef 要求名字本身就是源码里的一个标识符
            # ⇒ 文本里没有 `name` 就不可能有定义（全量解析两棵业务树只为了找它一次的性价比太低）。
            if name not in source_scan.read_text(str(path)):
                continue
            tree = source_scan.parse(str(path))
            for node in ast.walk(tree):
                if isinstance(node, ast.FunctionDef) and node.name == name:
                    found.append(path.name)
        return found

    definers = definers_of("is_transient_error")
    # 只有 common.distribution 是真实实现；B 层允许同名但必须是纯转发，且**恰好一份**。
    assert set(definers) >= {"distribution.py"}, definers
    forwarders = [d for d in definers if d != "distribution.py"]
    assert len(forwarders) == 1, definers
    # 转发件的家由**实存**决定（可能在 `trainer/` 或 `biz/`）——不写死某一棵树。
    fwd_src = source_scan.read_text(str(source_scan.logic_module(str(root), forwarders[0])))
    fwd_tree = ast.parse(fwd_src)
    # 转发 = 一条 `return common.distribution.is_transient_error(e)`；判据是 AST 里的
    # return-call 形状，不是文件里有没有这行字（换行/别名都跑不掉，注释提到也不误红）。
    returned = {
        ast.unparse(n.value)
        for n in ast.walk(fwd_tree)
        if isinstance(n, ast.Return) and n.value is not None
    }
    assert returned >= {"common.distribution.is_transient_error(e)"}, (
        f"B 层转发形状变了：{sorted(returned)}"
    )
    fwd_refs = {n.id for n in ast.walk(fwd_tree) if isinstance(n, ast.Name)}
    fwd_refs |= {n.attr for n in ast.walk(fwd_tree) if isinstance(n, ast.Attribute)}
    assert {"TRANSIENT_HTTP_STATUS", "_BUSY_HINT"}.isdisjoint(fwd_refs), (
        "判据逻辑被复制回 B 层（它只许住在 common.distribution）"
    )

    # B 层调用点不变：`import trainer.batch_eval` 拿到的那一名字必须就是上面那份转发。
    import trainer.batch_eval as be

    home = importlib.import_module(source_scan.logic_dotted(str(root), forwarders[0]))
    assert be.is_transient_error is home.is_transient_error, forwarders

    # rollout 腿的单局执行面在 2026-11-13 拆到 `trainer/queue_worker.py`：
    # 接线判据连新家一起扫，否则扫描面只是看起来还在。
    a_layers = (
        source_scan.read_text(str(root / "trainer" / "dispatch.py")),
        source_scan.read_text(str(root / "trainer" / "queue_worker.py")),
    )
    c_layer = source_scan.read_text(str(root / "trainer" / "eval_dispatch.py"))
    # 任务级统一派发（2026-11-04）后 eval 腿的单局执行面搬进 `worker/eval_exec.py`：
    # 瞬断/404/409 的判据与重取随它走——接线判据连它一起扫，否则扫描面只是看起来还在。
    exec_layer = source_scan.read_text(str(root / "worker" / "eval_exec.py"))
    # 两条腿各自执行单局传输：rollout 在 A 层（dispatch + queue_worker），eval 在 exec 层。
    def _callees(tree: ast.AST) -> set[str]:
        """调用名；端口形态 `(PORT.x or impl)(…)` 两个操作数**都**算。

        P0-8 第一百三十六刀起 `refresh_weights` 走 `QWORKER`（§566）：只记外层 BoolOp 的
        文本会让接线判据静默漏掉那个函数本身（“端口化 = 合法摘掉接线”的假绿）。
        """
        names: set[str] = set()
        for n in ast.walk(tree):
            if not isinstance(n, ast.Call):
                continue
            if isinstance(n.func, ast.BoolOp):
                names |= {ast.unparse(v) for v in n.func.values}
            else:
                names.add(ast.unparse(n.func))
        return names

    rollout_called: set[str] = set()
    for src in a_layers:
        rollout_called |= _callees(ast.parse(src))
    # 接线判据 = rollout 腿整体真的调到了那几个单源函数（AST 调用名，不是源码文本）
    for name in (
        "common.distribution.is_transient_error",
        "common.weights_client.refresh_weights",
        # F1：取包丢失（404 重启）也必须接线；判据与标记只在 common.distribution（单源）
        "common.task_client.is_task_lost_error",
        "common.distribution.forget_weights_node",
    ):
        assert name in rollout_called, f"{name} 没接线"

    def has_409(tree: ast.AST) -> bool:
        return any(isinstance(n, ast.Constant) and n.value == 409 for n in ast.walk(tree))

    def has_task_lost_literal(tree: ast.AST) -> bool:
        return any(
            isinstance(n, ast.Constant) and n.value == "task lost on node" for n in ast.walk(tree)
        )

    rollout_trees = [ast.parse(src) for src in a_layers]
    # 409 是可刷新条件，rollout 腿必须有这一分支；标记字面量只许待在
    # common.task_client（AST 常数，不是文本里有没有这三个字符）。
    assert any(has_409(t) for t in rollout_trees) and not any(
        has_task_lost_literal(t) for t in rollout_trees
    ), "rollout 腿缺 409 分支，或标记字面量被复制进 A 层"
    exec_tree = ast.parse(exec_layer)
    assert has_409(exec_tree) and not has_task_lost_literal(exec_tree), (
        "eval 执行层缺 409 分支，或标记字面量被复制进执行层"
    )
    # eval 派发器只登记/下发权重：传输判据（含 409 分支）不得被它重新内联一份。
    c_consts = {n.value for n in ast.walk(ast.parse(c_layer)) if isinstance(n, ast.Constant)}
    assert c_consts.isdisjoint({409, "task lost on node"}), (
        "eval_dispatch 又内联了传输判据常数（409 自愈 / 取包丢失标记只许在执行层）"
    )
    # is_task_lost_error 只许有一份实现（2026-11-19 随任务协议簇搬进 `task_client`；
    # 判据仍是「只此一份」——不得复制回 A/B/C 层，也不得在 distribution 留副本）。
    assert definers_of("is_task_lost_error") == ["task_client.py"]


def test_trace_enabled_env_contract(monkeypatch) -> None:
    """事件级追踪开关：缺省由调用方定，`EVAL_TRACE_EVENTS` 可强制开/关。"""
    monkeypatch.delenv("EVAL_TRACE_EVENTS", raising=False)
    assert common.distribution.trace_enabled() is False
    assert common.distribution.trace_enabled(default=True) is True
    for truthy in ("1", "true", "YES", "on"):
        monkeypatch.setenv("EVAL_TRACE_EVENTS", truthy)
        assert common.distribution.trace_enabled(default=False) is True
    for falsy in ("0", "false", "off", ""):
        monkeypatch.setenv("EVAL_TRACE_EVENTS", falsy)
        assert common.distribution.trace_enabled(default=True) is False


def test_post_weights_parallel_logs_per_node_and_ready(monkeypatch) -> None:
    """权重阶段必须留下可判读的事件：逐节点耗时 + 「ready on N/M … in Xs」总计。"""
    lines: list[str] = []
    _set(monkeypatch, common.weights_client, post_weights=lambda *a, **kw: "kept")

    nd = {"id": "n1", "url": "http://n1"}
    ok = common.weights_client.post_weights_parallel(
        [nd],
        "it1",
        "ab" * 32,
        b"{}",
        timeout=5.0,
        kind="eval",
        hooks=common.weights_client.PushHooks(log=lines.append),
    )

    assert ok == [nd]
    assert any("weights[eval] -> n1 (kept," in line for line in lines), lines
    assert any("ready on 1/1 nodes" in line and "sha abababababab" in line for line in lines), lines


def test_abort_active_requests_never_blocks_and_gates_new_requests() -> None:
    """收工断连必须「立即！马上！」：close() 可能被响应体的读线程持锁阻塞。

    实测（2026-09-19 800 局探针）：主线程在 `abort_active_requests` 里卡了 **81 秒**
    —— 该批 181s 就跑完 800 局，收工白占 32% 墙钟。契约：置位 + 交 daemon 线程关连接，
    本函数只登记与计数，绝不等待；且置位后同作用域的新请求直接抛（transient）。
    """

    entered = threading.Event()
    release = threading.Event()
    finished = threading.Event()

    class SlowResp:
        def close(self) -> None:
            # 夹具模拟的工作量：close() 等读线程让出内部锁（实测 81s）；这里改成**由测试放行**，
            # 于是「abort 有没有等它」成了事件判据，而不是耗时上界（2026-11-15 换掉 `dt < 0.5`）。
            entered.set()
            try:
                release.wait(30.0)
            finally:
                finished.set()

    common.distribution.set_request_tag("t-abort")
    key = ("t-abort", SlowResp())
    common.distribution._REQUESTS.track(key)
    counted: list[int] = []

    def _abort() -> None:
        counted.append(common.distribution.abort_active_requests("t-abort"))

    try:
        th = threading.Thread(target=_abort, daemon=True)
        th.start()
        th.join(timeout=10.0)
        assert not th.is_alive(), "abort 没回来 ⇒ 它在等 close()"
        assert counted == [1], counted
        # ★ 核心判据：abort 回来的时候 close() **还在里面**（同步实现到不了这里）
        assert not finished.is_set(), "abort 返回时 close 已完成 ⇒ 收工路径等了它"
        assert common.distribution.abort_scope("t-abort") is True
        with pytest.raises(common.distribution.DistError) as ei:
            common.distribution.node_request("http://127.0.0.1:9/never", "", 1.0)
        assert ei.value.transient is True, "收工态拒绝必须按瞬断分类（调用方丢弃/背压）"
        # 别的作用域不受影响（rollout 与 eval 同进程并发，绝不能误伤）
        assert common.distribution.abort_scope("rollout") is False
    finally:
        release.set()
        assert entered.wait(10.0), "收工路径必须真的去关连接（不是只置位）"
        assert finished.wait(10.0), "放行后 close() 必须自己跑完"
        common.distribution._REQUESTS.untrack(key)
        common.distribution.clear_abort()
        common.distribution.set_request_tag("")
        assert (
            common.distribution.abort_scope("t-abort") is False
        )  # clear_abort 复位（下一单元可用）


def test_clear_abort_is_scope_selective() -> None:
    """新一轮开工只清**自己的**作用域，别把兄弟课程已收工的 scope 重新解封。

    多课程同进程共享 `RUN_ID`：全局 `clear_abort()` 会把另一门课刚 settled 的
    `evalscope:*` 一起清掉，那一轮的尾巴线程重新获准发请求（2026-11-02 复核）。
    无参调用仍是全清：旧调用方逐字不变。
    """
    common.distribution.clear_abort()
    try:
        common.distribution.abort_active_requests("scope-a")
        common.distribution.abort_active_requests("scope-b")
        common.distribution.clear_abort("scope-a")
        assert common.distribution.abort_scope("scope-a") is False
        assert common.distribution.abort_scope("scope-b") is True
        common.distribution.clear_abort()
        assert common.distribution.abort_scope("scope-b") is False
    finally:
        common.distribution.clear_abort()


def test_ping_nodes_parallel_accepts_key_and_authkey(monkeypatch) -> None:
    """节点配置两种键名都要认：归一化形态 `key` 与 rl-config 原始 `authKey`。

    旧实现（2026-09-19 B6 现场探针实测）只读 authKey ⇒ 把归一化过的配置喂进来会静默
    401，整批节点判为「ping 失败」——而 post_weights_parallel 两种都认，两边不一致。
    """
    seen: list[tuple[str, str]] = []

    def fake_ping(url: str, auth_key: str, timeout: float = 3.0):
        seen.append((url, auth_key))
        return {"evalSupport": True}

    _set(monkeypatch, common.distribution, node_ping=fake_ping)
    nodes = [
        {"id": "a", "url": "http://a", "key": "K1"},
        {"id": "b", "url": "http://b", "authKey": "K2"},
        {"id": "c", "url": "http://c", "key": "K3", "authKey": "STALE"},
    ]
    out = common.distribution.ping_nodes_parallel(nodes, timeout=1.0)
    assert [x is not None for x in out] == [True, True, True]
    assert seen == [("http://a", "K1"), ("http://b", "K2"), ("http://c", "K3")]


def test_poll_result_lets_a_programmer_error_through(monkeypatch) -> None:
    """窄捕的另一半：轮询里的程序员错不许被读成「节点慢」，重试到 deadline 再报超时。

    2026-11-15 之前这里是 `except Exception`（注释写着「瞬断」）——于是 `node_request` 回包之后
    解包/记账里抛的 `AttributeError` / `KeyError` 也被当成隧道抖动，睡一下重试，直到预算耗尽抛
    `deadline exceeded`。现场得到的是「节点跑了 X 分钟还没回结果」，真因一行都没有（与
    `remote/hub_http.py` 探针那条同族）。改成 `NET_ERRORS` 后这类错立刻穿出去。
    """

    def buggy_request(url: str, auth_key: str, timeout: float = 30.0, **kw):
        raise AttributeError("'bytes' object has no attribute 'get'")

    _set(monkeypatch, common.distribution, node_request=buggy_request)
    _set(monkeypatch, common.task_client.time, sleep=lambda _s: None)

    with pytest.raises(AttributeError):
        common.task_client._poll_result(
            "http://node",
            "tok",
            {"iterId": "r.1", "stage": 0, "seed": 1},
            budget=0.05,
            poll_s=0.01,
        )
