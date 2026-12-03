"""引导期凭据 / 代理环境单测（2026-09-17 Kaggle 事故回归）。

为什么有这组用例：Kaggle 上「完整引导（userspace tailscale）之后」读平台 Secrets
（HUB_TOKEN 等）必失败——userspace 出站代理只转发 Tailscale IP，公网 HTTPS 走不通；
失败又被 `secret()` 吞成空串 ⇒ `/code` 401 ⇒ 会话终结。Colab 走的是
`google.colab.userdata`（localhost 通道，被 NO_PROXY 覆盖）所以从没暴露。

覆盖面（全部 hermetic：不碰真 tailscaled / 真网络 / 真平台 Secrets）：
  * `tailscale_boot.set_proxy_env`：NO_PROXY **合并**而非覆盖；大小写双写；
  * `tailscale_boot.platform_net_env`：临时还原平台代理 / 退出后恢复 tailnet 代理；
  * `tailscale_boot.start_daemon`：引擎顺序阀门（CFG `ts_engine`）；
  * `notebook_boot.run`：★ 三个凭据必须在 `ensure()` **之前**读完（本组核心回归）；
  * `notebook_boot.run`：HUB_TOKEN 读不到时**响亮报错**（不再落到误导性的 401）。
"""

from __future__ import annotations

import inspect
import io
import os
import zipfile
from pathlib import Path

import pytest

import remote.notebook_boot as nb
import remote.notebook_runtime as runtime
import remote.tailscale_boot as ts


def _set(monkeypatch, target, **over) -> None:
    """按名批量换模块属性（P0-8 第一百三十三刀）。

    本文件的 patch 面是 notebook 引导 / tailscale 常量与子进程，全是公开位。
    """
    for name, value in over.items():
        monkeypatch.setattr(target, name, value)


TAILNET_HTTP = f"http://{ts.PROXY}"
TAILNET_SOCKS = f"socks5://{ts.PROXY}"


def _env(key: str) -> str | None:
    """取某变量的大小写两份之一（ruff SIM112 禁字面量小写环境变量名 → 用 key.lower()）。"""
    return os.environ.get(key) or os.environ.get(key.lower())


@pytest.fixture(autouse=True)
def _clean_proxy_env(monkeypatch: pytest.MonkeyPatch):
    """每个用例从「没有任何代理环境」出发，并清掉模块级原值快照。"""
    for k in ts.PROXY_ENV_KEYS:
        monkeypatch.delenv(k, raising=False)
    ts._ORIG_PROXY_ENV.clear()
    yield
    ts._ORIG_PROXY_ENV.clear()


# ─────────────────────────── set_proxy_env / platform_net_env ───────────────────────────


def test_set_proxy_env_merges_no_proxy(monkeypatch: pytest.MonkeyPatch) -> None:
    """平台原有 NO_PROXY 条目必须保留（旧实现整条覆盖 ⇒ 平台内网服务被塞进 tailnet 代理）。"""
    monkeypatch.setenv("NO_PROXY", ".kaggle.com,169.254.169.254")
    monkeypatch.setenv("HTTP_PROXY", "http://platform-proxy:3128")

    ts.set_proxy_env({"no_proxy_extra": "100.64.0.0/10"})

    assert os.environ["HTTP_PROXY"] == TAILNET_HTTP
    assert os.environ["ALL_PROXY"] == TAILNET_SOCKS
    no_proxy = os.environ["NO_PROXY"]
    for entry in (
        "localhost",
        "127.0.0.1",
        "::1",
        "100.64.0.0/10",
        ".kaggle.com",
        "169.254.169.254",
    ):
        assert entry in no_proxy, f"NO_PROXY 丢了 {entry}: {no_proxy}"
    # 小写镜像（部分工具只认小写）
    assert _env("HTTP_PROXY") == TAILNET_HTTP
    assert _env("NO_PROXY") == no_proxy


def test_platform_net_env_restores_platform_proxy(monkeypatch: pytest.MonkeyPatch) -> None:
    """with 内 = 平台自己的代理（缺省则「不存在」）；with 外 = tailnet 代理照旧。"""
    monkeypatch.setenv("HTTP_PROXY", "http://platform-proxy:3128")
    ts.set_proxy_env()

    with ts.platform_net_env():
        assert os.environ["HTTP_PROXY"] == "http://platform-proxy:3128"
        assert _env("HTTP_PROXY") == "http://platform-proxy:3128"
        assert _env("ALL_PROXY") is None  # 引导前本就没有 ⇒ 还原成「没有」
    assert os.environ["HTTP_PROXY"] == TAILNET_HTTP
    assert os.environ["ALL_PROXY"] == TAILNET_SOCKS


def test_platform_net_env_restores_on_exception(monkeypatch: pytest.MonkeyPatch) -> None:
    ts.set_proxy_env()
    with pytest.raises(RuntimeError), ts.platform_net_env():
        assert "HTTP_PROXY" not in os.environ
        raise RuntimeError("boom")
    assert os.environ["HTTP_PROXY"] == TAILNET_HTTP


def test_platform_net_env_is_noop_when_nothing_was_injected(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """从未注入（kernel 模式 / ensure 未跑）⇒ 原样放行。

    回归：旧实现无条件按 `_ORIG_PROXY_ENV`（空）清空代理变量 —— 用户自己带的
    `net_proxy`（例阿里云 DSW 的内网代理）会在首次公网下载前被抹掉。
    """
    monkeypatch.setenv("HTTPS_PROXY", "http://corp-proxy:7890")
    with ts.platform_net_env():
        assert os.environ["HTTPS_PROXY"] == "http://corp-proxy:7890"
    assert os.environ["HTTPS_PROXY"] == "http://corp-proxy:7890"


# ─────────────────────────── 引擎顺序阀门 ───────────────────────────


class _FakeProc:
    pid = 4242
    returncode = None

    def poll(self) -> None:
        return None

    def kill(self) -> None:
        return None


def test_start_daemon_engine_order(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    """`ts_engine=userspace` 跳过 kernel 尝试；默认顺序仍是 kernel 优先。"""
    _set(monkeypatch, ts, SOCK=str(tmp_path / "tailscaled.sock"))
    _set(monkeypatch, ts, STATE_DIR=str(tmp_path / "state"))
    _set(monkeypatch, ts, DAEMON_LOG=str(tmp_path / "tailscaled.log"))
    _set(monkeypatch, ts, state=lambda: "Running")
    seen: list[tuple[list[str], dict]] = []

    def _popen(argv, **kwargs):
        seen.append((list(argv), kwargs))
        Path(ts.SOCK).write_text("", encoding="utf-8")  # _alive 要求 socket 在
        return _FakeProc()

    _set(monkeypatch, ts.subprocess, Popen=_popen)

    assert ts.start_daemon(lambda _m: None, "userspace") == "userspace"
    suffix = [f"--socket={ts.SOCK}", f"--statedir={ts.STATE_DIR}"]
    assert len(seen) == 1
    assert seen[0][0] == [
        "tailscaled",
        "--tun=userspace-networking",
        f"--socks5-server={ts.PROXY}",
        f"--outbound-http-proxy-listen={ts.PROXY}",
        *suffix,
    ]
    assert seen[0][1]["stderr"] == ts.subprocess.STDOUT
    assert seen[0][1]["start_new_session"] is True
    assert seen[0][1]["stdout"] is not None

    seen.clear()
    assert ts.start_daemon(lambda _m: None) == "kernel"
    assert seen[0][0] == ["tailscaled", *suffix], "默认顺序必须仍是 kernel 优先"


# ─────────────────────────── run()：凭据前置（核心回归） ───────────────────────────


def _rl_cfg() -> dict:
    return {
        "mode": "rl",
        "rl_mode": "pull",
        # 故意与 HUB_IP 凭据指向不同的机器：这样「凭据压过 CFG」是可观测的
        "hub_url": "http://100.64.0.9:8787",
        "hub_ip": "",
        "hub_port": 8787,
        "ts_authkey": "",
        "ts_ephemeral": True,
        "push_port": 8790,
        "device": "cpu",
        "max_session_hours": 2,
        "epoch_mult": 1.25,
    }


@pytest.fixture
def _pull_capture(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> dict:
    """让真实 `_pull` 解包空 ZIP，并在公开下载/运行时边界捕获参数。"""
    buf = io.BytesIO()
    with zipfile.ZipFile(buf, "w"):
        pass
    raw = buf.getvalue()
    captured: dict = {"specs": [], "configs": []}

    def _fetch(spec):
        captured["specs"].append(spec)
        return raw

    def _run(cfg):
        captured["configs"].append(cfg)
        return 0

    _set(monkeypatch, nb, CODE_DIR=str(tmp_path / "worker-code"))
    _set(monkeypatch, nb.sys, path=list(nb.sys.path))
    _set(monkeypatch, nb.tailscale_boot, fetch_guarded=_fetch)
    _set(monkeypatch, runtime, run_notebook=_run)
    return captured


def test_run_reads_credentials_before_installing_tailnet_proxy(
    monkeypatch: pytest.MonkeyPatch, _pull_capture: dict
) -> None:
    """★ 回归：引导（userspace 代理装上）之后不得再读凭据。

    旧实现里 HUB_TOKEN 在 `ensure()` 之后才读 ⇒ Kaggle 上读失败被吞成空串 ⇒ /code 401。
    这里用假 secret + 假 ensure 复刻当时的时序：任何凭据在 tailnet 代理生效后被读，断言即红。
    本机 hub 地址（`HUB_IP`）与它同批：同样是「只能公网取、引导后就够不着」的值。
    """
    calls: list[str] = []

    def _fake_secret(key: str, cfg_val: str = "") -> str:
        assert os.environ.get("ALL_PROXY") != TAILNET_SOCKS, (
            f"凭据 {key} 是在 tailnet 代理装上**之后**才读的 —— "
            "Kaggle 上公网 HTTPS（平台 Secrets）此时已走不通（2026-09-17 事故）"
        )
        calls.append(key)
        return {
            "TS_AUTHKEY": "ak",
            "HUB_TOKEN": "ht",
            "PUSH_TOKEN": "pt",
            "HUB_IP": "100.64.0.5",
        }[key]

    def _fake_ensure(cfg: dict, log) -> dict:
        assert cfg["ts_authkey"] == "ak", "TS_AUTHKEY 必须在引导前就绪"
        ts.set_proxy_env(cfg)  # 模拟 userspace 落地：改写进程代理环境
        log("Tailscale IP = 100.64.0.5 (mode=userspace)")
        return {"ip": "100.64.0.5", "mode": "userspace", "sock": ts.SOCK, "proxy": ts.PROXY}

    _set(monkeypatch, nb.tailscale_boot, ensure=_fake_ensure)

    assert nb.run(_rl_cfg(), lambda _m: None, _fake_secret, None) == 0
    assert calls == ["TS_AUTHKEY", "HUB_TOKEN", "PUSH_TOKEN", "HUB_IP"]
    assert len(_pull_capture["specs"]) == len(_pull_capture["configs"]) == 1
    spec = _pull_capture["specs"][0]
    # HUB_IP 凭据（100.64.0.5）压过 CFG 的 hub_url（100.64.0.9）
    assert spec.url == "http://100.64.0.5:8787/code"
    assert spec.headers == {"Authorization": "Bearer ht"}
    assert spec.label == "code.zip"
    runtime_cfg = _pull_capture["configs"][0]
    assert runtime_cfg["mode"] == "pull"
    assert runtime_cfg["hub_url"] == "http://100.64.0.5:8787"
    assert runtime_cfg["hub_token"] == "ht"
    assert runtime_cfg["push_token"] == "pt"
    assert runtime_cfg["epoch_mult"] == 1.25


def test_run_falls_back_to_cfg_hub_url_when_hub_ip_unset(
    monkeypatch: pytest.MonkeyPatch, _pull_capture: dict
) -> None:
    """`HUB_IP` 未设（老会话没建这个 Secret）时仍按 CFG 手填的 `hub_url` 连——不破旧用法。"""
    _set(
        monkeypatch,
        nb.tailscale_boot,
        ensure=lambda cfg, log: {
            "ip": "100.64.0.5",
            "mode": "userspace",
            "sock": ts.SOCK,
            "proxy": ts.PROXY,
        },
    )

    def _cfg_only_secret(key: str, cfg_val: str = "") -> str:
        # 老会话：只有 TS_AUTHKEY / HUB_TOKEN，没建 HUB_IP
        return {"TS_AUTHKEY": "ak", "HUB_TOKEN": "ht"}.get(key, "")

    assert nb.run(_rl_cfg(), lambda _m: None, _cfg_only_secret, None) == 0
    assert _pull_capture["specs"][0].url == "http://100.64.0.9:8787/code"
    assert _pull_capture["configs"][0]["hub_url"] == "http://100.64.0.9:8787"


def test_pull_takes_no_secret_reader() -> None:
    """`_pull` 不再持有 secret 句柄——避免顺手在引导后读凭据（签名级防回归）。"""
    params = inspect.signature(nb._pull).parameters
    assert "secret" not in params
    assert list(params) == ["cfg", "log", "keepalive_stop", "hub", "hub_tok", "push_tok"]


def test_run_fails_loudly_when_hub_token_missing(monkeypatch: pytest.MonkeyPatch) -> None:
    """HUB_TOKEN 读不到时直接点名，不再以「/code 401 — HUB_TOKEN 不一致」误导排障。"""

    def _fake_secret(key: str, cfg_val: str = "") -> str:
        return "ak" if key == "TS_AUTHKEY" else ""

    _set(
        monkeypatch,
        nb.tailscale_boot,
        ensure=lambda cfg, log: {
            "ip": "100.64.0.5",
            "mode": "userspace",
            "sock": ts.SOCK,
            "proxy": ts.PROXY,
        },
    )
    with pytest.raises(SystemExit) as ei:
        nb.run(_rl_cfg(), lambda _m: None, _fake_secret, None)
    assert "HUB_TOKEN 未读到" in str(ei.value)
