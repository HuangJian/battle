"""remote/remote_worker_serve.py — push 模式 GPU 侧服务端入口（`python -m remote.remote_worker_serve`）。

独立 CLI（DECISIONS §340 补充 4，方向翻转）：notebook 一行
`!python -m remote.remote_worker_serve --port 8790 --token <token>` 起服务，再起
`cloudflared tunnel --url http://localhost:8790`，把打印的 URL 贴进 HUB 侧
rl-config 的 nodes 条目（gpu_push: true）。实现全部在 remote/worker_server。
"""

from __future__ import annotations

from pathlib import Path

from common.cli import house_parser, run_main
from common.paths import REPO_ROOT
from remote.worker_server import WorkerKnobs, WorkerServeSpec, epoch_mult_of, serve_forever


def main() -> None:
    ap = house_parser(description="remote PPO worker server (push mode, cloud GPU)")
    ap.add_argument("--port", type=int, default=8790)
    ap.add_argument("--token", default="", help="Bearer token（与 HUB 共享密钥）")
    ap.add_argument("--token-file", default="", help="从文件读取 token（避免进程列表泄露，H10）")
    ap.add_argument(
        "--work", default="tmp/remote-worker-serve", help="job/payload/code_cache 工作目录"
    )
    ap.add_argument("--device", default="cpu", help="torch device: cpu / cuda / cuda:0")
    ap.add_argument(
        "--hub-url",
        default="",
        help=(
            "hub 基址（如 http://100.x:8787）。非空时每个 job 出结果后给 hub 发一条"
            " result-ready 通知（用 --token 鉴权），让 hub 立即来取；"
            "空 = 纯轮询（旧行为）。通知失败不影响结果"
        ),
    )
    ap.add_argument("--threads", type=int, default=0, help="torch intra-op threads (0=default)")
    ap.add_argument(
        "--epoch-mult",
        type=epoch_mult_of,
        default=1.0,
        help=(
            "PPO 每轮更新遍数 × N（缺省 1.0 = 课程/manifest 原样；向上取整、最少 1）。"
            "训练侧旋钮：不改采样量/评估语料"
        ),
    )
    ap.add_argument(
        "--lock-file",
        default="",
        help="单实例锁路径（缺省 nn-training/.worker_server.<port>.lock；按端口键控）",
    )
    args = ap.parse_args()
    token = args.token
    if args.token_file:
        token = Path(args.token_file).read_text(encoding="utf-8").strip()
    # 2026-09-08 双 tmp 统一：相对 --work 锚定仓库根（本文件在 nn-training/remote/ 下 ⇒
    # 上溯 3 层；2026-09-30 刀 7 前它在 nn-training/ 下、上溯 2 层），不再落到 nn-training/tmp
    # （specs 以 cwd=nn-training spawn 时相对路径走偏）。
    work = Path(args.work)
    if not work.is_absolute():
        work = REPO_ROOT / work
    serve_forever(
        WorkerServeSpec(
            port=args.port,
            token=token,
            work_dir=work,
            knobs=WorkerKnobs(
                device=args.device,
                torch_threads=args.threads,
                epoch_mult=args.epoch_mult,
                hub_url=args.hub_url,
            ),
            lock_file=args.lock_file,
        )
    )


if __name__ == "__main__":
    run_main(main)
