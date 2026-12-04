"""replay 转换的**池化路径**：暖 worker 跑转换，且失败一律回退一次性 spawn。

为什么（2026-11-16 云机 P0 ⑤ 实测）：每 shard 起一个新进程要付 ~0.45–0.6 s 启动 + 模块加载，
转换本身只有 126 ms/shard ⇒ 350 shard 白烧 130 s，700 shard 规模把 P0 的「转换 ≤2 min」顶到 3 倍。
修法 = 接进长驻池（`worker/serve_pool.py`，协议唯一实现 `tools/sim/serve-loop.ts`）。

本文件钉的是 **Python 编排面**（转换器本身的 serve 等价性由
`tests/replay-to-shard-serve.test.ts` 逐字节钉住）：
  ① 有池时每个 shard 都是一条池任务（`[converter, '--shard-dir', <tmp>]`），不是冷启动子进程；
  ② 池给不出确定成功（`try_capture` 返回 None）⇒ **回退一次性**且仍产出合格产物（只慢不错）；
  ③ 池在 finally 里被 `close()` + 打一行 summary（否则留下常驻进程、也看不到省了多少）。
"""

from __future__ import annotations

import dataclasses
import hashlib
import json
import subprocess
import sys
from pathlib import Path

import pytest

ROOT = Path(__file__).resolve().parents[2]
if str(ROOT) not in sys.path:
    sys.path.insert(0, str(ROOT))

from remote import replay_corpus as rc
from worker import serve_pool
from worker.serve_pool import PoolBuildSpec


# P0-8 第一百五十刀：全文件唯一一处 `monkeypatch.setattr`。目标都是公开注入点
# （`replay_corpus.resolve_js_runtime` / `physical_cores`、`serve_pool.make_pool`）。
def _set(monkeypatch, target, **over):
    """给一个模块装一组覆盖（本文件唯一一处 `monkeypatch.setattr`）。"""
    for name, value in over.items():
        monkeypatch.setattr(target, name, value)


CONV = """\
import sys, json
from pathlib import Path
import numpy as np
args = sys.argv[1:]
d = Path(args[args.index('--shard-dir') + 1])
n = json.loads((d / 'replay_meta.json').read_text(encoding='utf-8'))['nSamples']
np.save(d / 'obs.npy', np.zeros((n, 2), dtype=np.uint8))
np.save(d / 'scalars.npy', np.zeros((n, 3), dtype=np.float32))
np.save(d / 'extra.npy', np.zeros((n, 4), dtype=np.float32))
print('ok')
"""


def _sha(raw: bytes) -> str:
    return hashlib.sha256(raw).hexdigest()


def _job(tmp_path: Path, n_shards: int = 2) -> tuple[Path, dict, list[Path]]:
    job = tmp_path / 'job'
    job.mkdir()
    conv = CONV.encode()
    (job / rc.CONVERTER_NAME).write_bytes(conv)
    shards: list[Path] = []
    for i in range(n_shards):
        d = job / f'rl_s2000_seed{i}'
        d.mkdir()
        (d / 'replay.json').write_text('{}', encoding='utf-8')
        (d / 'replay_meta.json').write_text(json.dumps({'nSamples': 4}), encoding='utf-8')
        shards.append(d)
    man = {'kind': 'ppo', 'corpus_fmt': 'replay', 'replay_converter_sha256': _sha(conv)}
    return job, man, shards


@pytest.fixture(autouse=True)
def _python_runtime(monkeypatch: pytest.MonkeyPatch) -> None:
    """把 JS 运行时换成本测试的 python（假转换器是 .py；编排面与运行时无关）。"""
    _set(monkeypatch, rc, resolve_js_runtime=lambda: sys.executable)


class _FakePool:
    """把每条任务**真的**跑掉（python 跑假转换器），并记下任务形状。"""

    def __init__(self) -> None:
        self.tasks: list[list[str]] = []
        self.closed = False
        self.summarised = 0

    def start(self) -> int:
        return 1

    def try_capture(
        self, argv: list[str], timeout_sec: float, *, label: str = '?', attempt: int = 1,
        kind: str = 'eval', where: str = '',
    ) -> tuple[float, list[str]] | None:
        self.tasks.append(list(argv))
        subprocess.run([sys.executable, *argv], check=True, capture_output=True)
        return (0.01, [])

    def summary(self) -> str:
        self.summarised += 1
        return f'[fake-pool] served={len(self.tasks)}'

    def close(self) -> None:
        self.closed = True


class _DeadPool(_FakePool):
    """`try_capture` 一律返回 None（池超时/熔断/握不上手）⇒ 必须回退一次性。"""

    def try_capture(self, argv, timeout_sec, **kw):
        self.tasks.append(list(argv))
        return None


class _RecordingPool(_FakePool):
    """只记任务形状、不跑子进程 —— 用于验证 verify-only 不落产物。"""

    def try_capture(
        self, argv, timeout_sec, *, label='?', attempt=1, kind='eval', where=''
    ):
        self.tasks.append(list(argv))
        return (0.01, [])


def test_pool_path_converts_and_closes(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    job, man, shards = _job(tmp_path)
    pool = _FakePool()
    _set(monkeypatch, serve_pool, make_pool=lambda *a, **k: pool)
    got = rc.convert_replay_corpus(
        job, shards, man, workers=2, pool_factory=serve_pool.pool_for_bundle
    )

    assert got['convert_jobs'] == 2 and got['reused'] == 0
    assert len(pool.tasks) == 2, '每个 shard 应恰好一条池任务'
    for argv in pool.tasks:
        assert argv[1] == '--shard-dir'
        assert argv[2].endswith('.conv-tmp'), '池任务打的是事务目录，不是已换入的 shard'
    for d in shards:
        for name in ('obs.npy', 'scalars.npy', 'extra.npy'):
            assert (d / name).is_file(), f'{d.name}/{name} 缺失'
        assert json.loads((d / rc.MARKER_NAME).read_text(encoding='utf-8'))['version'] == rc.MARKER_VERSION
    assert pool.closed is True, '池必须在 finally 里关掉，否则留下常驻进程'
    assert pool.summarised == 1, '轮末要留一行池读数'


def test_pool_failure_falls_back_to_oneshot(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    job, man, shards = _job(tmp_path)
    pool = _DeadPool()
    _set(monkeypatch, serve_pool, make_pool=lambda *a, **k: pool)
    got = rc.convert_replay_corpus(
        job, shards, man, workers=1, pool_factory=serve_pool.pool_for_bundle
    )

    assert got['convert_jobs'] == 2
    assert len(pool.tasks) == 2, '池先被问过'
    for d in shards:
        for name in ('obs.npy', 'scalars.npy', 'extra.npy'):
            assert (d / name).is_file(), f'回退后仍必须产出（只慢不错）：{d.name}/{name}'
        assert (d / rc.MARKER_NAME).is_file()
    assert pool.closed is True


def test_pool_passed_fixed_mode_and_bundle_entry() -> None:
    """池入口 = 预建 bundle 自己（payload 里没有 TS 树），mode 由池钉成 conv。"""
    seen: dict[str, object] = {}

    def fake_make_pool(spec: PoolBuildSpec) -> None:
        seen.update(dataclasses.asdict(spec))
        return None

    orig = serve_pool.make_pool
    vars(serve_pool)["make_pool"] = fake_make_pool
    try:
        out = serve_pool.pool_for_bundle(
            'bun-stub', Path('/x/replay_converter.js'), 3, lambda _m: None
        )
    finally:
        serve_pool.make_pool = orig

    assert out is None
    assert seen['entry'] == 'replay_converter.js'
    assert seen['fixed_mode'] == 'conv'
    assert seen['for_script'] == str(Path('/x/replay_converter.js'))


def test_convert_workers_scales_with_physical_cores(monkeypatch: pytest.MonkeyPatch) -> None:
    """缺省宽度 = 物理核数（write）/ ⌈11/8 × 物理核⌉（verify-only），再受 shard 数收敛。

    8 物理/16 逻辑的标定：write 8w 最稳、verify-only 11w 最快。宽度必须跟着机器走，
    不能把 8/11 写死（4 核云机会过订阅，16 物理核又白留一半）。
    """
    # (物理核, write, verify-only)
    for cores, write, verify in (
        (1, 1, 2),
        (2, 2, 3),
        (4, 4, 6),
        (6, 6, 9),
        (8, 8, 11),
        (12, 12, 17),
    ):
        _set(monkeypatch, rc, physical_cores=lambda c=cores: c)
        assert rc.convert_workers() == write, f'physical={cores}'
        assert rc.convert_workers(verify_only=True) == verify, f'physical={cores}'
    # 显式值优先（不被核数夹取），非法值收敛到 ≥1
    _set(monkeypatch, rc, physical_cores=lambda: 8)
    assert rc.convert_workers(1) == 1
    assert rc.convert_workers(12) == 12
    assert rc.convert_workers(0) == 1
    assert rc.convert_workers(-3) == 1
    # 少于宽度时按 shard 数收敛（别为 3 个 shard 起 11 个 worker）
    assert rc.convert_workers(shards=3) == 3
    assert rc.convert_workers(shards=350) == 8
    assert rc.convert_workers(verify_only=True, shards=3) == 3
    assert rc.convert_workers(verify_only=True, shards=350) == 11


def test_str_shard_dirs_from_unpack_are_accepted(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    """**生产形状**：`unpack_payload` 扫出来的是 str 目录（`download.py:810`）。

    2026-11-17 云端第一次真跑 replay：`_corpus_bytes` 里 `sd / "replay.json"` 收到 str ⇒
    `TypeError: unsupported operand type(s) for /: 'str' and 'str'`，job 报 FAILED 后
    无限重领，队列看着像卡住（日志只有一行 FAILED，没有 traceback）。这里把入口归一
    钉住：str 与 Path 两种形状必须产出同一份读数与产物。
    """
    job, man, shards = _job(tmp_path)
    pool = _FakePool()
    _set(monkeypatch, serve_pool, make_pool=lambda *a, **k: pool)

    as_str = [str(d) for d in shards]
    got = rc.convert_replay_corpus(
        job, as_str, man, workers=2, pool_factory=serve_pool.pool_for_bundle
    )

    assert got['convert_jobs'] == 2 and got['reused'] == 0
    assert got['shards'] == 2
    for d in shards:
        for name in ('obs.npy', 'scalars.npy', 'extra.npy'):
            assert (d / name).is_file(), f'str 入口也必须真的转出来：{d.name}/{name}'
    # 池任务的 label 取的是 `sd.name`（str 上没有 .name ⇒ 入口归一前必炸）
    assert all(argv[2].endswith('.conv-tmp') for argv in pool.tasks)
    assert pool.closed is True


def test_verify_only_uses_11_width_and_skips_writes(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    """verify-only 是诊断路径：缺省 11（受 shard 收敛），且不写产物/标记/事务目录。"""
    job, man, shards = _job(tmp_path)
    pool = _RecordingPool()
    seen: list[int] = []

    def fake_factory(runtime: str, converter: Path, workers: int):
        seen.append(workers)
        return pool

    _set(monkeypatch, rc, physical_cores=lambda: 8)
    got = rc.convert_replay_corpus(job, shards, man, verify_only=True, pool_factory=fake_factory)

    assert seen == [2], '11 受 2 个 shard 收敛'
    assert got['convert_workers'] == 2
    assert got['convert_jobs'] == 2 and got['reused'] == 0
    for argv in pool.tasks:
        assert argv[1] == '--shard-dir'
        assert not argv[2].endswith('.conv-tmp'), 'verify-only 打真实 shard，不建事务目录'
        assert argv[-1] == '--verify-only'
    for d in shards:
        assert not (d / rc.MARKER_NAME).exists(), 'verify-only 不写完成标记'
        for name in ('obs.npy', 'scalars.npy', 'extra.npy'):
            assert not (d / name).exists(), f'verify-only 不写 {name}'
    assert pool.closed is True and pool.summarised == 1


def test_pool_width_and_readout_follow_workers(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    """池宽度与读数都跟着解析出的宽度走（不是跟着缺省值走）。"""
    job, man, shards = _job(tmp_path)
    pool = _FakePool()
    seen: list[int] = []

    def fake_factory(runtime: str, converter: Path, workers: int):
        seen.append(workers)
        return pool

    _set(monkeypatch, rc, physical_cores=lambda: 7)
    got = rc.convert_replay_corpus(job, shards, man, pool_factory=fake_factory)
    # 2 个 shard ⇒ 宽度收敛到 2（不为 2 个 shard 起 7 个 worker）
    assert seen == [2], '工厂拿到的是 min(核数, shard 数)'
    assert got['convert_workers'] == 2, '读数里要能看见实际宽度'

    # 显式 width 覆盖（同样受 shard 数约束）
    got2 = rc.convert_replay_corpus(job, shards, man, workers=3, pool_factory=fake_factory)
    assert seen == [2, 2] and got2['convert_workers'] == 2


# ---------------- 意图线（plan/intent-replay-corpus.plan.md P1）----------------
#: 只写 obs/scalars 的假转换器 —— 意图线的真实形态（`INTENT_SHARD_FILES` 里没有 extra）。
CONV_INTENT = """\
import sys, json
from pathlib import Path
import numpy as np
args = sys.argv[1:]
d = Path(args[args.index('--shard-dir') + 1])
n = json.loads((d / 'replay_meta.json').read_text(encoding='utf-8'))['nSamples']
np.save(d / 'obs.npy', np.zeros((n, 2), dtype=np.uint8))
np.save(d / 'scalars.npy', np.zeros((n, 3), dtype=np.float32))
print('ok')
"""


def _intent_job(tmp_path: Path) -> tuple[Path, dict, list[Path]]:
    job, man, shards = _job(tmp_path, n_shards=1)
    conv = CONV_INTENT.encode()
    (job / rc.CONVERTER_NAME).write_bytes(conv)
    man['mode'] = 'intent'
    man['replay_converter_sha256'] = _sha(conv)
    return job, man, shards


def test_corpus_products_follow_the_policy_line() -> None:
    """产物集由 job manifest 的 `mode` 决定（intent 没有 extra.npy）。"""
    assert rc.corpus_products({'mode': 'intent'}) == ('obs.npy', 'scalars.npy')
    assert rc.corpus_products({'mode': 'intent', 'entityTokens': 17}) == (
        'obs.npy',
        'scalars.npy',
        'entities.npy',
        'entity_mask.npy',
    )
    assert rc.corpus_products({'mode': 'per-tick'}) == rc.PRODUCTS_PETICK
    assert rc.corpus_products({}) == rc.PRODUCTS_PETICK, '缺键 = per-tick（与 corpus_fmt 同口径）'


def test_intent_line_converts_without_extra(tmp_path: Path) -> None:
    """意图线：转换成功、无 extra.npy、标记可复用（第二遍全 reused）。"""
    job, man, shards = _intent_job(tmp_path)
    got = rc.convert_replay_corpus(job, shards, man)
    assert got['convert_jobs'] == 1 and got['reused'] == 0
    d = shards[0]
    assert (d / 'obs.npy').is_file() and (d / 'scalars.npy').is_file()
    assert not (d / 'extra.npy').exists(), 'intent 清单里没有 extra.npy ⇒ 不该出现'
    assert (d / rc.MARKER_NAME).is_file()
    again = rc.convert_replay_corpus(job, shards, man)
    assert again['reused'] == 1 and again['convert_jobs'] == 0


def test_petick_line_still_demands_extra(tmp_path: Path) -> None:
    """反向：同一份「不写 extra」的转换器在 per-tick 线上必须被拒 —— 验收不能靠宽容放过。"""
    job, man, shards = _job(tmp_path, n_shards=1)  # 无 mode ⇒ per-tick
    conv = CONV_INTENT.encode()
    (job / rc.CONVERTER_NAME).write_bytes(conv)
    man['replay_converter_sha256'] = _sha(conv)
    with pytest.raises(rc.ProtocolError, match='extra'):
        rc.convert_replay_corpus(job, shards, man)


def test_worker_format_gate_catches_missing_option_low_metrics(tmp_path: Path) -> None:
    """worker 端自动检测语料格式：option-low replay 缺 metrics.npy 必须在转换前拒收。

    现场 2026-12-01（job ef3c3de7a77630e9）：shard 带 replay.json 但缺 metrics.npy，
    旧自检只看 replay.json ⇒ 一路走到 TS 转换器才报 `missing metrics.npy`（弱诊断）。
    """
    from common.errors import ProtocolError
    from common.shard import option_low_replay_shard_files

    d = tmp_path / 'rl_s2000_seed1'
    d.mkdir()
    (d / 'manifest.json').write_text(
        json.dumps({'collector': 'OPTION-LOW-RL', 'corpus_fmt': 'replay'}), encoding='utf-8'
    )
    for name in option_low_replay_shard_files():
        if name == 'metrics.npy':
            continue
        (d / name).write_bytes(b'')
    with pytest.raises(ProtocolError) as ei:
        rc.verify_corpus_format([d], {'kind': 'ppo', 'corpus_fmt': 'replay'})
    assert 'metrics.npy' in str(ei.value)


def test_wire_diet_reward_is_a_legal_metrics_substitute(tmp_path: Path) -> None:
    """wire-diet P1 把 metrics.npy 换成 reward.npy+reward_meta.json ⇒ 自检必须放行。

    现场 2026-12-01（job 22d6ed610c8b0a56）：重采后 70/70 shard 仍被自检拒收 ——
    自检把**合法形态**当成坏包；训练核 `option_low_shard.OPTION_LOW_SHARD_SPEC_REWARD`
    早就认 reward.npy（与 per-tick 的 `need_any` 同源）。
    """
    from common.shard import REWARD_META_NAME, REWARD_NAME, option_low_replay_shard_files

    d = tmp_path / 'rl_s2000_seed1'
    d.mkdir()
    (d / 'manifest.json').write_text(
        json.dumps({'collector': 'OPTION-LOW-RL', 'corpus_fmt': 'replay'}), encoding='utf-8'
    )
    for name in option_low_replay_shard_files():
        if name == 'metrics.npy':
            continue
        (d / name).write_bytes(b'')
    (d / REWARD_NAME).write_bytes(b'')
    (d / REWARD_META_NAME).write_text('{}', encoding='utf-8')
    rc.verify_corpus_format([d], {'kind': 'ppo', 'corpus_fmt': 'replay'})
