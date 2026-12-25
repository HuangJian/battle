# 采样节点搭建手册（sampler-agent）

> 目标：把额外的机器接入 RL 分布式采样队列，作为协调器之外的采样算力。
> 安全提醒：`--allow-jobs` 与 `--dev-code` 都会把节点变成远程代码执行面，默认关闭。
> 已验证/规划的平台：**Android 平板**（Termux）、**Google Cloud Shell**（cloudflared 隧道）；
> 任何能跑 bun 1.4.x 且满足三道硬门的盒子同理。
> 本文是自足 runbook：按序执行即可，无需其他上下文。仓库约束见根目录 `AGENTS.md`。

## 0. 架构与数据流（谁连谁）

```
协调器（Windows, trainer/run_rl.py 常驻）
  │  每轮迭代开始时：读 rl-config.json → GET /v1/ping 各节点
  │  → POST /v1/weights 下发权重 → 中央队列派局
  ▼
各节点 = HTTP 服务端（bun sampler/sampler-agent.ts --port 8443 --workers N）
  每个任务：GET /v1/task?stage&seed&... → 本地 spawn 一局 headless 游戏
  → 子进程内打 BCV2 容器（v3.6，无 base64）→ 异步模式经 /v1/result 轮询取包
    （旧同步长连接模式保留兼容）→ 协调器落盘 itN/dist/<node>/
```

要点：
- **节点是服务端**，协调器主动连它。节点只需允许入站 8443（或用出站隧道暴露，
  见 §4）。
- **配置动态生效**：协调器每轮 rollout 前重读 `nn-training/rl-config.json`，
  加/改节点**不需要重启训练**，下一轮迭代自动生效。
- 任务级超时 900s 由协调器兜底回队重试；协议自带 20s 心跳字节防中间设备
  空闲回收连接——长任务可安全穿过反向代理。

### 0.1 ad-hoc 作业（`--allow-jobs`，默认关）

`POST /v1/bundle` + `/v1/job` 让协调器把任意入口脚本作为**单局任务**发到节点执行。
开启 `--allow-jobs` 等价于**远程代码执行**：job 代码能读节点上的 `sampler/agent.auth`、环境变量
secrets、权重与仓库文件；`--include` 的路径校验只约束「传什么」，不是运行时沙箱。
只给专用低权限用户/容器、仓库只读、job 环境不含 secrets 的节点开启。入口契约、CLI、协议、
完整排障与安全 runbook 见 **`docs/nn/ad-hoc-jobs.md`**（设计：`plan/ad-hoc-sim-jobs.plan.md`）。

- 入口：`runOne(task)` 同步单局；结果随 HTTP 回传（没有 `task.out`）；`--check` 探针失败回
  `422 entry-contract`。
- 协调器：`bun tools/sim/dist-job.ts --entry tmp/... --games N --include ... --out ...`；
  支持 `--nodes a,b`（`--node` 兼容）、`--tasks`、`--param`、`--fresh-every N`、`--resume`
  （meta 全字段绑定）、`--local-slots`（仅 ≤100 全节点失败时本机 fallback；>100 永不本地续跑）。
- 节点端点：`GET/POST /v1/bundle`、`POST /v1/job`、`POST /v1/job/task`（202+token，同
  `(jobId,id)` 幂等）、`GET /v1/job/result`、`GET/DELETE /v1/job/:id`；`/v1/ping` 报
  `jobSupport`/`jobWorkers`，`/v1/status` 报 `trainingLeaseUntil`/`jobs[]`（含 `breakerStopped`）。
  训练 lease（90s）或训练在飞 ⇒ `429 training-busy`；超出 `--job-max-workers` 预算 ⇒
  `429 job-capacity`；worker 连续失败阈值 ⇒ 作业级熔断停止补位。
- 根与保留：`WORK_DIR/bundles/<bundleHash>/` 只读共享；`WORK_DIR/jobs/<jobId>/` 可写；
  job 闲置默认 30min（`--job-idle-ms`）回收池但保留根；`DELETE` 清根；非活跃根与 bundle 各
  保留最近 K=5（保护活跃 job/activeCode）；启动清孤儿根与半包。`--fresh-every N` 每 N 局换
  worker 进程（防长驻模块状态漂移）。
- 安全预检：`--allow-jobs` / `--dev-code` 启动前检查 root、仓库可写、secret 类环境变量名并
  响亮告警（不打印值）；`SAMPLER_JOB_SAFETY_STRICT=1` 时有告警即拒绝启动。runbook：专用低权限
  用户/容器、仓库只读、`env -i` 清 secrets、`WORK_DIR` 单独授权。

### 0.2 dev 代码快照（`--dev-code`，默认关）

`POST /v1/code` 让训练侧把工作区新代码（含未提交改动）推到节点上切换执行面，
用于「改 `src/nn/**` 不 commit/push 直接跑集群」。这也等价于**远程代码执行**：
只给可信节点开启；关闭时端点与旧 agent 一样返回 404，ping 的 `devCodeSupport` 为 false。
本机 self-node 由控制台显式带 `--dev-code`，远端节点需在启动命令中自行加。

切换契约：读包前先置 `codeUpdating`，有在飞任务回 409 `busy/inflight`，并发切换回 409
`busy/updating`；期间 `/v1/task` 回 503 `code-updating`。`X-Prewarm-Workers: N` 控制预热槽数
（`0..workers`），`?prewarm=wait` 等预热完成再应答；预热失败只记日志，不影响切换成功。
响应里的 `pool:{ready,target}` 是当前 generation 已就绪数 / 本次预热目标。预热与任务的惰性
spawn 共用串行门，首个 worker 打出 `__SERVE_READY__` 前不会并行 fork；已就绪 worker 直接复用。
`/v1/status` 的 `codeSource` / `agentCodeHash` / `codeCache` 可供运维确认当前执行面与缓存占用。
排障：先看 `/v1/status.codeGeneration/codeRoot/codeCache`，再看日志里的
`activeCode generation=… prewarm=…`；`agentCodeHash` 与部署版本不符说明 agent 本体需要
push+restart，而不是重推 dev 快照。

## 1. 三道硬门（任一不过，节点当轮被剔除）

| 门 | 要求 | 当前基准 |
|---|---|---|
| bun 版本 | major.minor 必须等于协调器本机 | **1.4.x**（patch 不同只警告可过） |
| codeHash | `sampler/codehash-files.txt` 展开的全部件与协调器字节一致 | checkout 到协调器当前 commit（在协调器上 `git rev-parse HEAD` 取实时值） |
| 网络与保活 | 协调器 → `<节点>:8443` 可达；进程不被系统杀 | 各平台保活方式见下文分节 |

## 2. 通用流程（所有平台一致）

```bash
# ① 安装 bun 1.4.x（平台差异见 §3/§4），验证：
bun --version                 # 必须 1.4.x

# ② 克隆仓库并锚定 commit（codeHash 门）
git clone <repo-url> battle2 && cd battle2
git checkout <协调器当前的完整 commit hash>
git status                    # 必须干净

# ③ 启动 agent（首启生成 sampler/agent.auth 并打印 authKey）
#    --workers 缺省 = **物理核数**（`physicalCores()`：min(真物理核, cgroup 配额, 亲和掩码)）；
#    池里每个 worker 常驻 ~75–100MB，按 HT 逻辑核预铺/放行只是把常驻内存翻倍 —— 显式传 N 才能覆盖。
#    ⚠ 别和协调器侧 `CFG.workers=0` 的 auto（物理核 ×2，IO 重叠）混淆：那是派工并发，不是本机池上限。
#    超卖判据在协调器侧：`workers 自检` 行与 `★ workers 超额认购`（ping ≥1.5×基准且 ≥1s）。
bun sampler/sampler-agent.ts --port 8443 --workers <N>
#    日志应出现: [sampler-agent] listening on 0.0.0.0:8443 workers=<N> ...

# ④ 解决"协调器如何连到我"——局域网直连或出站隧道（§3/§4）
# ⑤ 记下访问地址与 authKey，进入 §5 协调器侧接入
```

磁盘余量 ≥2GB（agent 自检：可用 <2048MB 拒单——阈值常量住
`sampler/agent/disk.ts`（`DISK_FLOOR_MB`），可用 `--disk-floor-mb` / `--disk-warn-mb`
覆盖，**不是** rl-config 键，别去配置里找）。

### 2.1 rollout 引擎：微基准自动选（engine × features 后端，DECISIONS §367）

⚠️ **别假设「node 一定比 bun 快」**——本机的微基准比的是 **(引擎 × features 后端)** 这个三元组，
不是引擎单轴。装上共享库后 bun 会走 native，实测反而赢 node+wasm（本机 2.66ms vs 3.52ms
⇒ 选 bun）。**唯一权威来源 = 启动日志/`GET /v1/ping` 的 `rolloutEngine` 与 bench 的
`BENCH-ARM`；排障时以它们为准，不要按本条的经验数字推断。**

三条臂与它们的量级（本机 win x64 稳态 forward）：

| 臂 | 何时出现 | 相对 |
|---|---|---|
| **bun + native** | `src/nn/conv/prebuilt/<本机目标>` 存在且首用 attestation 通过 | **最快**（~2.6ms；内核重排后约 1.6ms） |
| bun/node + wasm | 无共享库，或 attestation 失败响亮回落 | 中（bun ~7.6ms / node ~4.6ms） |
| bun/node + TS | wasm 资产也缺（会静默变慢！） | 最慢（~14×） |

同一个 wasm 内核（`src/nn/conv/prebuilt/wasm/conv.wasm`）推理，node(V8) 比 bun(JSC) 快 ~1.6×
（本机实测 features 4.62ms vs 7.55ms；端到端单局 ~1.4×）。**agent 本体始终跑 bun**，只是采样子进程交给 node：

- **引擎=本机微基准自动选**（五平台实测：V8 只在 win/wsl x64 赢、mac/arm64 bun 赢；装上
  native 后 bun 臂通常翻盘）：启动时实测两引擎稳态 forward（~0.3-0.5s/次），选快者（3% 迟滞）；
  决策按 bun/node 版本 + wasm sha + native 库 sha 缓存 → 日常重启零开销，升级后自动重测。
  日志里 `BENCH-ARM native` 表示 bun 臂真走了 native（若是 wasm/ts 而本机有库 ⇒ 看 ATT 那一行）。
- node 要求 **≥ v22**；选中 node 时 `bun build --target=node` 预打包 exporter。
- 不满足/打包失败/子进程连续失败 2 次 → **自动回退 bun**，行为与旧版完全一致。
- 开关：`--no-node` 或 `SAMPLER_ENGINE=bun` 强制 bun；`SAMPLER_ENGINE=node` 强制 node；
  `SAMPLER_NODE_BIN=/path/to/node` 指定参与基准的 node。
- 自检：启动行含 `rolloutEngine=node (v26.8.1)`；`GET /v1/ping` 有 `rolloutEngine` /
  `nodeVersion` 字段。
- ⚠️ 若打包产物里 `prebuilt/wasm/conv.wasm`（与 `prebuilt/<平台>/conv_native.*`）缺失，
  会**静默回退**（wasm 缺失 ⇒ TS 路径 14× 慢；native 缺失 ⇒ 回落 wasm）——
  rollout-runner 会按同一相对路径把它们镜像进产物，不要手工删 `tmp/dist-agent/node-bundle/`。

## 3. Android 平板（Termux，局域网直连）

### 3.1 环境

- 安装 ADB
- 安装 Termux： https://github.com/termux/termux-app/releases
- adb 连接 Termux
  ```bash
  export ANDROID_SERIAL="318b9188c234" #192.168.0.96 MI CC 9e
  export ANDROID_SERIAL="DYEYUOLNBI5LH6FQ" #192.168.0.97 unused
  export ANDROID_SERIAL="4P7TY5SWOJ6HK7S8" #192.168.0.98 weread

  adb shell

  run-as com.termux

  export PATH=/data/data/com.termux/files/usr/bin:$PATH
  export HOME=/data/data/com.termux/files/home
  cd $HOME
  /data/data/com.termux/files/usr/bin/bash
  ```

- 安装 git
  ```bash
  pkg update && pkg upgrade -y
  termux-wake-lock              # 防 CPU 休眠；另到系统设置关 Termux 电池优化
  pkg install git -y
  ```

- 安装 bun
  ```bash
  export http_proxy="http://192.168.0.99:7890"
  export https_proxy="http://192.168.0.99:7890"

  pkg install proot-distro
  proot-distro install ubuntu
  proot-distro login ubuntu

  apt update && apt install curl unzip -y

  curl -fsSL https://bun.sh/install | bash
  source ~/.bashrc
  bun --version

  git clone https://github.com/HuangJian/battle.git
  cd battle; bun install
  bun battle/sampler/sampler-agent.ts --port 8443 --workers 7
  ```

- 配置 ssh
  ```bash
  proot-distro login ubuntu

  apt update && apt install openssh-server -y
  mkdir -p ~/.ssh && chmod 700 ~/.ssh
  nano ~/.ssh/authorized_keys
  chmod 600 ~/.ssh/authorized_keys

  nano /etc/ssh/sshd_config

  killall sshd
  /usr/sbin/sshd
  nano ~/.bashrc
  ```


### 3.2 启动与暴露

按 §2 启动 agent 后，平板在局域网内即天然可达——协调器直接填
`http://<平板IP>:8443`（`ip addr | grep inet` 查 IP）。无隧道环节。

`--workers` 建议：8 核平板先 **4**，稳定后升 6（缺省 = 物理核数，8 核机 = 8；传值即覆盖）。
一局一个单线程进程。
空闲回收默认开：池空闲 ≥30min 时收回到 floor=min(4, workers)（`--pool-floor` 调保底、
`--pool-idle-ms 0` 关）——池「只涨不回缩」的最大项由它兜住，热路径常见波次仍零冷启。
全程插电；热节流导致后期变慢是物理现象，不是故障。

复核**入库的 arm64 内核产物**（不改任何代码、设备上零编译）：USB 连着设备就能跑
`bun tools/diag/arm64-prebuilt-probe.ts`（exit 0 = PASS；比的是 `git show HEAD:` 里的老产物与现役
`prebuilt/linux-arm64/conv_native.so`，用 Termux 自带 python3，约 15 s）。

## 4. Google Cloud Shell（cloudflared 出站隧道）

### 4.1 为什么必须走隧道

Cloud Shell 的端口预览（`*.cloudshell.dev`）有账号鉴权墙：程序化客户端
（curl / Python urllib）访问会被 302 重定向到
`ssh.cloud.google.com/cloudshell/jwt?...` 登录页——拿回来的不是 JSON 而是
HTML `<a>Found</a>` 页。协调器的 `node_ping` 必然失败。**换任何 header 都绕不过。**
另外 Cloud Shell 禁一切入站 TCP，只允许出站连接。

解法：**cloudflared quick tunnel** —— 只发出站连接，把流量反向送到本机 8443；
免注册免费。我们协议自带的 20s 心跳正好能穿过 CF 代理的空闲超时。

### 4.2 步骤

```bash
# 在 Cloud Shell 终端里（agent 本体按 §2 先跑起来并 curl localhost 自证）：
wget https://github.com/cloudflare/cloudflared/releases/latest/download/cloudflared-linux-amd64 -O cloudflared
chmod +x cloudflared && mkdir -p ~/bin && mv cloudflared ~/bin/
~/bin/cloudflared tunnel --url http://localhost:8443
# 输出会给一个 https://xxxx-yyyy.trycloudflare.com
```

⚠️ quick tunnel 的 URL **每次重启 cloudflared 都会变**，变了要同步改
rl-config.json。要固定 URL 需注册 Cloudflare 账号建命名隧道（免费档即可）。

### 4.3 Cloud Shell 特有坑

- **每周 50 小时配额 + ~20 分钟无活动回收 VM**：进程死了别慌——任务会在
  900s 超时后自动回队重试，零数据丢失；重连后重启 agent + cloudflared，
  权重下一轮自动重新 POST（幂等设计）。要主动压低回收频率，见 §4.4。
- 只有 1~2 vCPU：定位为**实验节点**，`--workers 2` 即可。
- bash 里 URL 用单引号包裹（反引号是命令替换，会执行失败）。

### 4.4 保活：协调器侧 SSH 心跳对抗空闲回收

Cloud Shell 的"inactivity"判定是**客户端 ↔ 会话通道之间有无数据传输**，
与机器负载无关：agent 的 CPU 占用、cloudflared 的出站隧道流量都不算数——
人一关浏览器标签页，约 20 分钟后 VM 必被回收。
对策：从协调器维持一条带心跳的 SSH 会话（`gcloud cloud-shell ssh` 可从本机直连）。

协调器侧（Windows）一次性准备：

```powershell
winget install Google.CloudSDK   # 或官方安装包：cloud.google.com/sdk/docs/install
gcloud auth login                # 浏览器完成 OAuth
# 首次 gcloud cloud-shell ssh 会生成 SSH 密钥对并请求会话授权，按提示确认即可
```

保活循环（随训练窗口启停；断线自动重连，可并进 trainer/run_rl.py 的启动脚本）：

```powershell
while ($true) {
  gcloud cloud-shell ssh `
    --ssh-flag='-oServerAliveInterval=60' `
    --ssh-flag='-oServerAliveCountMax=10'
  Start-Sleep -Seconds 30
}
```

要点：

- `ServerAliveInterval=60` 每 60s 向会话通道发一次心跳字节，正好压住 20 分钟
  空闲计时器——与 §0 协议自带 20s 心跳穿 CF 空闲超时同一思路，对象换成 Google 会话层。
- Cloud Shell 侧把 agent 与 cloudflared 放 `tmux`（预装）里跑：SSH 瞬断的几十秒
  间隙进程不受影响，重连循环 30s 内把会话续上。
- **绕不过的硬上限**：单会话 12h 硬杀（重连即重置时钟）；50 小时/周配额意味着
  24×7 保活物理不可能（需 168h/周）——保活必须绑定训练窗口，收训即停。
- 收益：少废在跑局（否则等 900s 才回队）；cloudflared 少重启 → quick tunnel URL
  稳定、rl-config.json 少改；人工重连次数趋零。
- 节点若要真正 7×24，正确路径是迁 GCE e2-micro 免费层或其他免费 VM：
  Cloud Shell 无配额豁免机制，天生不是常驻算力。

## 5. 协调器侧接入（Windows）

编辑 `nn-training/rl-config.json`，`nodes[]` 追加：

```json
{
    "id": "tablet",
    "url": "http://<节点地址>:8443",
    "authKey": "<该节点 sampler/agent.auth 内容>",
    "concurrency": 4,
    "enabled": true
}
```

**concurrency 与 `--workers` 的关系（2026-11-14 起）**：不再要求 `concurrency ≤ --workers`。
派工线程每局会被隧道往返与结果回传整段占住（实测 `wall 9.3s` / 节点服务 `2.3s`），所以
`concurrency` 略大于 `--workers` 是**有意**的——多出的那部分在节点准入队列里排队（有界：
`--admission-wait-ms` 12s / `--admission-queue-max` 32），不是故障。判据换成可观测的：
`/v1/status.admission.waiting` 持续大于「派工数 − workers」、或 `timedOut` 递增 ⇒ 降并发。
派发日志会打 `concurrency=N（config=C workers=W cpus=P）`；`C > 2W` 时同一行尾部追加「超额派工」。
（历史教训：2026-08-24 的「concurrency > workers ⇒ 连败熔断」在旧实现里成立，因为那时
池满直接 503 且计入 nodeFailStreak；准入排队上线后 503 走背压豁免，见 docs/nn/legacy.md §10.4。）

安全：authKey 是节点唯一门禁。走公网隧道时尤其保管好；疑似泄露就删掉该节点
的 `sampler/agent.auth` 重启 agent 轮换，再同步更新 rl-config.json。

## 6. 接入验证清单（按序核对）

1. 协调器日志（`tmp/run_rl-*.out.log` 最新一份）出现：
   `[dist] node <id>: online, concurrency=N`
2. 随后一行：`[dist] weights -> <id> (kept/purged)`
3. 逐局结算行出现 `node=<id> sX/seedY elapsed=NNs`
4. 节点侧自证：`curl -s -H "Authorization: Bearer <key>" localhost:8443/v1/status`
   → `gamesDoneTotal > 0` 且 `lastError` 为空
5. 巡检 HTML 的 byNode 统计出现该节点

## 7. 故障排查表

| 症状（协调器日志） | 根因 | 处置 |
|---|---|---|
| `node X: ping failed — excluded` | 休眠 / 网络不通 / 进程没起 | wake-lock；确认 agent 存活；从 PC `Test-NetConnection <ip> -Port 8443` |
| curl 得到 `<a>Found</a>` / jwt 重定向页 | Cloud Shell 端口预览鉴权墙 | 改走 §4 cloudflared 隧道 |
| `codeHash mismatch — excluded (red)` | commit 不一致或有本地改动 | `git status` 必须干净且在指定 commit；日志含 `local=xxx remote=yyy`——按 §7.1 双侧 codehash-report diff 定位 |
| 日志连续多轮 `(dedup) — excluded` | 同 (agent hash, 期望 hash) 已被要求重启过（F1 键含期望值） | 训练机改集内文件 commit+push 后期望 hash 变化自动再发升级；持续 dedup 按 §7.1 双侧 diff |
| `bunVersion ... differs — excluded (red)` | 非 1.4.x | 更换 bun 构建（major.minor 必须一致） |
| 大量 `HTTP 503: {"error":"busy"}` | concurrency 显著大于节点的真实容量（准入队列也满了） | 先看 `/v1/status.admission.waiting`/`timedOut`；持续升就调低 rl-config.json 的 concurrency（单次 503 是背压豁免，不算节点故障） |
| `wver not cached here` (409) | 该节点尚未收到本轮权重 | 等下轮 weights POST；持续出现则查 POST 失败行 |
| `Remote end closed` | 传输中断连（休眠/省电断网） | 插电 + wake-lock；任务 900s 超时自动回队 |

> `/pool` 页面已随控制台 Preact 化下线（W4-4：路由删除，请求返回 404）。节点池统计与
> 控制统一在主控机训练控制台 `http://127.0.0.1:8900` 查看。

### 7.1 codeHash stale 双侧诊断（codehash-report，plan/dist-codehash-stale-fix.md §4）

`codeHash mismatch` 只说明两侧不一致，看不出差在哪一侧。双侧各生成一份文件级报告，diff 即定位：

```bash
# ① 训练机（协调器工作区）：
python -c "import sys,common.distribution;sys.stdout.reconfigure(newline='\n');print(common.distribution.code_hash_report())" > local.tsv
# ② 节点：
bun sampler/codehash-report.ts > mac.tsv
# ③ 对比：
diff local.tsv mac.tsv
```

> Windows 上的 Python stdout 会把 `\n` 翻译成 `\r\n`（bun 侧恒为 `\n`）——不加
> `sys.stdout.reconfigure(newline='\n')` 会让 diff 每行都报差异（内容其实一致）。
> Unix 训练机可直接用 `python -c "import common.distribution;print(common.distribution.code_hash_report())"`。

报告每行 `sha8\tsize\trelPath`（按路径排序），末行 `codeHash=<full>`——多文件 / 少文件 /
内容不同一目了然。节点侧也可用 `bun sampler/sampler-agent.ts --print-code-hash-files`
（输出同格式）。常见结论与处置：

| 现象（diff 结论） | 处置 |
|---|---|
| 节点多出 `.DS_Store` / 临时文件（`.pyc`/`*~`/`*.log` 等） | 删除；此类噪声已由 F3 过滤规则永久免疫（双侧同规则） |
| 节点有本地未提交改动 | 决定 commit+push，或 `git checkout -- <文件>` 还原（**禁用 git stash**） |
| `core.autocrlf` 与训练机（`input`）不一致 | 对齐后重新 checkout 集内文件 |
| `src/nn/conv/prebuilt/wasm/conv.wasm`（或 `prebuilt/<平台>/conv_native.*`）字节不同 | 从训练机复制覆盖，勿在节点本地重编（`bun sampler/native-build.ts --cross` 一次重出 9 native + wasm） |
| 分支/目录不对 | 确认 agent 的 `REPO_ROOT` 与分支 = 训练机 `UPGRADE_BRANCH` |

> 训练机侧自身先自查：`common.distribution.dirty_hash_files()` 非空（集内有未提交改动）时，远端
> pull 永远无法收敛到期望 hash——先 commit+push 再谈节点。

### 7.2 节点运维 CLI（ops-ping）

`bun sampler/scripts/ops-ping.ts [--node mac] [--branch <branch>] [--pull] [--restart]`

- 缺省：对 `nn-training/rl-config.json` 里的节点逐个 `GET /v1/ping`，报告存活/版本。
- `--pull`：对选中节点发 `POST /v1/update`（只拉代码，不重启）。
- `--restart`：发 `POST /v1/restart`（应用最新代码）。
- 脚本按 `import.meta.dir` 定位仓库根，**不依赖调用方 cwd**；旧名 `test-dist-ops.ts`
  已删除（名字易被误当测试）。

## 8. 确定性说明（为什么跨架构安全）

游戏模拟只用 JS double 四则运算 + 种子化整数 RNG（mulberry32），IEEE 754 语义
跨平台一致；同 major.minor 的 bun 使用同一 JSC 引擎。macos 节点已在生产中跨架构
贡献通过 `validate_result` 校验的战果，arm64-Android / x64-CloudShell 同理。

### 2.2 长驻 serve worker（默认开；`--no-persist` 关闭）

每局一次性子进程要付进程启动 + wasm 编译 + JIT 预热。per-tick rollout 默认走长驻 worker
（exporter `--serve`：stdin 一行一局），第 2 局起每局省 ~0.4s（Windows 实测；proot 下进程
启动更贵、收益更大）。本机验证 1 spawn + N reuse，产物与一次性路径逐字节相同。
- 回退链完备：worker 异常/超时**本局自动回退一次性 spawn**（不丢局）；连续 3 次失败自动熔断，
  本进程余生改回一次性（保险丝）。`--no-persist` 可整体关闭。
- 节点建议 A/B 观察指标：`time node -e 1` / `time bun -e 1`（进程启动成本）+ 局均墙钟与吞吐（局/h）。
