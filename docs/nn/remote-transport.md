# NN 远程链路与传输 — 技术档案

> hub / worker / 云机 / 离线任务包 / 回传 / 优先级调度。
>
> **来源**：2026-09-23 由 `docs/nn.progress.md`（单文件 7.9k 行）按主题拆分；本节内编号
> 为本文件局部编号（倒序：新条目置顶、号大，`§1` 最旧），旧编号对照见
> `docs/nn.progress.md` 附录。每节内容拆分时**未改写**（只更新了内部交叉引用）。

## §170 dev 代码快照：`/v1/code` 默认关，靠节点能力位与 manifest 三层校验（2026-12-09）

**目的**：改 `src/nn/**` 后不 commit / 不 push，也能让集群节点用工作区新代码跑 rollout / eval。

**显式 opt-in（两侧都默认关）**
- 节点：`sampler-agent --dev-code`。关闭时 `GET/POST /v1/code` 一律 404（与旧 agent 一致），
  `/v1/ping.devCodeSupport=false`；开启才为 `true`。本机 self-node 由控制台显式带该参数，
  远端节点由运维在 runbook 里自行决定。
- 训练：`rl.dev_code_sync=true` 或一次性 `NN_DEV_CODE_SYNC=1`。关闭时 rollout / eval / batch
  三条腿都不打包、不探针、不 POST，节点旧 codeHash 由训练侧原有 codeHash 门排除。

**能力位门**：Python `ensure_cluster_code` 只向 `devCodeSupport is True` 的节点推送；无能力节点
直接记入 `CodeSyncResult.unsupported`，**不打包、不探针、不 POST**。`devCodeSupport` 是运行期
能力位，与 `jobSupport` 同理，不进 `CAPABILITIES` 常量表。

**三层校验**（`sampler/code-snapshot.ts` + `sampler/agent/routes/jobs.ts`）
1. 启动时锁存 dev manifest 的 sha256；请求 manifest 被改 ⇒ `manifest-changed`。
2. 快照根按条目重算 `codeHash`；与 manifest 不符 ⇒ `codehash-mismatch`。
3. agent 自身字节 guard；被换 ⇒ `agent-code-changed`。

`dev-json-v1` 包新增可选 `digest`（全部条目 digest）；`codeHash` 保持「代码身份」语义，dev 快照为
manifest 展开后的 hash。

**busy-quiesce（2026-12-09）**
- `POST /v1/code`：读 body **之前**同步置 `codeUpdating=true`；先查 `inflight>0` ⇒
  `409 {error:busy,reason:inflight}`，另一次切换在飞 ⇒ `409 {error:busy,reason:updating}`。
- `/v1/task`：入口查一次；同步路径在 `admit()` await 之后、spawn 之前再查一次，命中则
  `releaseAdmission()` 并回 `503 {error:code-updating,retryAfter:2}`；异步路径在 `begin()` 前用
  `canBegin` 复查，命中同样归还准入。
- 同 root+codeHash 的重复 POST 是幂等空操作：不清 result/failed 缓存、不重置 breaker、不重复预热。

**P3 观测 / 预热**
- `/v1/status` 基础字段新增 `codeSource`（repo/dev）、`agentCodeHash`（启动时 memo，不随快照变）；
  `codeCache={active,snapshots,bytes}` 来自 bundle 仓库只读扫描（`/v1/ping` 同基础字段）。
- `X-Prewarm-Workers: N`：缺省 `workers`，非数字回退缺省，越界夹到 `0..workers`。
- `?prewarm=wait`：响应前 await 预热，期间 `codeUpdating` 保持 true；预热失败只记日志，仍回 200。
  默认异步预热；切代码成功会重置 persist 补位熔断（代码切换不是 worker 故障）。
- 切换响应带 `pool:{ready,target}`：`ready` 是当前 generation 已就绪 worker 数，`target` 是本次
  有效预热槽（同 hash 幂等时回 `workers`）；异步预热下 ready 可能仍为 0，协调器可据此做有界轮询。
- spawn→ready 串行门：预热与任务惰性 spawn 共用 promise 链，任何时刻只有一个 worker 在
  `spawn → __SERVE_READY__`；任务等门后先复用已就绪 worker，预热等门后复选目标/容量，避免首波
  异步预热与任务同时 fork 把弱机事件循环饿死。
- dashboard self-node 顶部显示 `codeSource`/generation/`codeCache` 与 `persistReady/workers`、
  停补位状态（旧 agent 缺字段时整块隐藏，不伪造 0）。
- `node_upgrade`：`dev_code_sync` 活跃时，仅 `codeHash` 不符（exporter 旧）不再重启；
  `agentVersion`/`agentCodeHash` 与 self 参考不符（agent 本体旧）仍走 push+restart；无 self 参考时
  保守判 stale，避免静默跳过 agent 升级。

**接线**：`sampler/agent/{config,handler,capabilities}.ts`、`routes/{jobs,status}.ts`、
`nn-training/remote/{dev_code,node_upgrade}.py`、`nn-training/trainer/{dispatch,eval_dispatch,batch_runner}.py`。
回归：TS `sampler/tests/{job-routes,config,status-payload,router,persist-generation}.test.ts`；Python
`tests/remote/{test_dev_code,test_node_upgrade}.py` 与三条腿的 `*_dev_code_sync_*` 用例。

**未做**：真机多节点零 push 验收、真机 busy-quiesce 压测、低权限隔离仍属外部验收；节点只给可信主机开启
（等价远程代码执行，见 `sampler/README.md §0.2`）。

## §169 停课的腿被重新派活时**续训了停课那门课**：产物根是机器级的，「本机优先」缺一个「同一门课」前提（2026-11-22）

**症状**（用户 notebook 原文）：g10-press 自主跑到 it331 → 重启云机 → 控制台停课 g10-press →
云机领到 g9-def，日志却：

```
[09:05:54] 清单里可领：g9-def
[09:05:55] 本机已有产物 it332（计划 it300 → it500，run=f242e1632f774e43）…
[09:05:59] ★ 包与本机不是同一段：本机 it332 … vs 包 it498→it1000 … 本机优先：**不**用包改写计划
[09:06:03] 开始训练：… --hub-course g9-def
```

g9-def 的包（it498→it1000）被判成「不是加长段」⇒ 本机优先 ⇒ 拿 g10-press 的 `plan.json`/
`manifest.json`/`<artifacts>/course.jsonc` 续训，`--hub-course g9-def` 只是把**别人的轮次**
报进 g9-def 的账本。

**根因**（两层，缺一不会出事）：
1. 产物根是**机器级**的：`offline_deliverable.local_root_path` 在「显式 `CFG.local_root` + 单课」
   时**不加课程层**（设计如此：老机器上的在跑段靠它续跑）。`CFG.course` 留空走清单发现时，
   同一台机换课 = 同一个产物根。
2. 「本机优先」的判据只有「三件齐」（`local_artifacts`）+「包是不是加长段」
   （`pack_extends_local`）——**没有一条问过「这批产物是哪门课的」**。课程本身也不是从 hub 派
   的包里读的：`run_standalone` 从 `<artifacts>/course.jsonc` 加载（`remote/run_loop.py`）。

**修复**（`remote/_offline_boot/03_pack.pyfrag` / `06_run.pyfrag`，生成物 `remote/offline_boot.py`）：
- `local_belongs_to_course(local, course, pack)`：① `<dest>/.course-name` 标记（开段时写，最准）；
  ② 老产物根没有标记 ⇒ 本的 `manifest.course_fp` 对包内 `manifest.course_fp`（缺则 `course.jsonc`
  字节 sha256）；③ 都判不出 ⇒ `None`（老行为，本机优先——不用猜值拦人）。
- 判据 `False` ⇒ **不以它为续跑点**：本课产物改落 `<dest>/<课>`（老产物一个字不动），先按该课
  自己的网络盘抽屉恢复，再照常判「加长段」。包也取不到 ⇒ `SystemExit` 列三条出路（不静默续训、
  不静默清空）。
- `claim_local_course`：三件齐 ∧ 无标记时写 `.course-name`；**别的课的标记绝不覆盖**（那是证据）。
- `_choose_pack` 的返回值多一项「产物根」——argv/`ensure_code`/`_deliver` 全部用它。

**口径**：同一门课但**课程文件改过**（`course_fp` 变）⇒ 按 D14 血缘算新实验，同样改落子目录从
包起跑（hub 的锚点就是本机 `last_it` 附近，不丢轮次）；要强行续老目录就自己搬或改 `CFG.local_root`。

**回归**：`tests/remote/test_offline_local_first.py` 五条（标记优先 / 指纹回退 / 别的课不续训 /
同课照旧本机优先 / 无包时响亮停手 + 标记写入）。红测结论：旧代码上新用例红在
`argv[0] == '--artifacts'`（= 正在续训停课那门），修复后 65 例全绿。

## §168 DSW 接不上 relay 的真因：cloudflared 回源写 `localhost` 被解析成 `::1`（502），且换端口后注册仍打 443（2026-11-19）

**症状（用户 notebook 日志 + 本机取证，同一时刻两件事同屏）**：

```
[20:12:48] 预检 → TLS 443 全 timeout；备用端口 :2096 通（ok）⇒ 本次改走 :2096
[20:12:50] relay 就绪：url=http://127.0.0.1:8787/relay/dsw        ← 长轮询**能通**
[20:12:50] relay 轮询失败（hub=…:2096，1.7s）：HTTP 502
[20:13:06] 注册失败: URLError: <urlopen error _ssl.c:989: The handshake operation timed out>
[20:16:14] 轮询 累计 20/30/40…170 次：HTTP 502 → HTTP 530
```

看起来是「隧道烂 + 注册烂」两个故障，五轮都在换域名 / 换机器 / 调代理。实际**两个各自独立的 bug**，
只有一个在 hub 侧：

### 根因 ①（hub 侧，502 的唯一来源）：`--url http://localhost:8787`

`cloudflared` 是 Go 二进制，`localhost` 在本机解析出 `::1` 后**只拨 IPv6 回环**，而 hub 绑的是
`127.0.0.1`（`netstat` 只有 `TCP 127.0.0.1:8787 LISTENING`）。于是每一条回源都是：

```
ERR Unable to reach the origin service … dial tcp [::1]:8787: connectex:
    No connection could be made because the target machine actively refused it.
```

CF 把它翻成 **502** 回给节点。本机取证读数：

| 探测 | 读数 |
|---|---|
| `curl http://127.0.0.1:8787/ping` | `401`（1.9ms，hub 活着） |
| `curl http://[::1]:8787/ping` | `curl: (7) Failed to connect … Could not connect` |
| `curl http://localhost:8787/ping` | `401`（curl 会 Happy-Eyeballs 回落 v4 ⇒ **掩盖**了问题） |
| 经公网隧道 `:2096/ping` **10 发并发** | **8×502 / 2×401** |
| cloudflared 日志 | `Unable to reach the origin service` **1080 条**，`12:12Z` 起随 16 条道起跳 |
| 旧的 `:2096` 预检为何曾报 `ok` | 那 2/10 的成功就是 `ok` 的来源 —— 预检**单发**，天然看不见 80% 的失败率 |

`530` 是同一件事的另一面：cloudflared 的 control stream 被掐（日志 `Connection terminated`
`12:16:14Z`，与节点的 530 突发**同一秒**），边缘重新注册前的那几秒没有活隧道。

**修法**：所有 spawn cloudflared 的地方，origin 一律写 **IPv4 字面量**
（`dashboard/src/stack/hub.ts` · `dashboard/src/stack/specs.ts` ·
`remote/rollout_node.py` · `remote/push_tunnel.py` · `remote/push_bootstrap.py`）。
不是「换个域名」也不是「换机器」——hub 一个字节都不用动。修后实测：同一条新隧道 `:443` 与
`:2096` 各 6 发并发 **0 个 502**，带 token `/ping` 两端口都 `200`，
`/relay/dsw/_poll?wait=0` 回 `{"req": null, "local_port": 8787}`。

⚠ `curl localhost` 会回落 v4、`cloudflared` 不会 ⇒ **本机复现不出来**，只能看 cloudflared 日志里的
`[::1]`。判据钉在代码里，别再用 `localhost` 试运气。

### 根因 ②（节点侧，永远注册不上的真因）：换端口的改写没交给注册

`probe_hub` 判 `port-blocked` 后，`RelayChannel.open` 只改**自己**的 `_args["hub_url"]`，而
`run()` 开头算出的 `hub_url` 原样传给了 `register()` ⇒ 长轮询在 `:2096` 上跑，注册恒打
`:443`（被中间层按 SNI 掐）⇒ `handshake operation timed out`，`★ 未注册` 一直挂着。
**注册吃不到通道的改写**，所以「通道就绪」与「未注册」能同时成立。

**修法**：`RelayChannel.hub_url` 属性（当前地址的唯一真相）+ `_open_relay` 里**一句**
`hub_url = relay.hub_url or hub_url` —— 首注册 / 240s 重注册 / 横幅 / 注销四处全部跟随，
非 relay 通道根本不进这个闭包（原样不动）。之所以写成「改一个局部变量」而不是「给三个调用点
包一层纯函数」：`rollout_node.py` 的 LOC 正好压在 1000 预算线上（999），任何 +1 行都要靠拆模块
偿还；而「同一份地址只有一个真相」本来就该由一个赋值点表达。

### 根因 ③（诊断面）：`_send` 把网关码当「应答」

`_probe_one_route` 早就把 502/504/52x/530 归成 `gateway-*`（不算通），而 `_send` 里
`except HTTPError: self._note_route(route); raise` —— 一是**不换路由**，二是把这条**坏**路由
记成「上次成功」，之后每一拍先撞它。现在网关码按**传输失败**处理：换下一条路由、不记 route、
全崩时把 `server` / `cf-ray` / 响应体前 120 字塞进死因行。

> 最后一条尤其值钱：`HTTP 502` 有三个作者（平台代理 / CF 边缘 / hub 反代），旧实现读了 4KB
> 就扔掉 ⇒ 五轮排查里没有一条读数能区分它们。现在的死因行长这样：
> `inherit=HTTP 502（server=cloudflare；cf-ray=a5cf…；body={"error":1033}）`。

### 根因 ④（同一事故的第二现场）：「代码修好了，但旧隧道还在服务」

上面三条改完、DSW 重新部署之后，节点**依然**满屏 502/530（22:32–22:55 那段日志）。取证发现
进程还是 21:16 起的那条：

```
pid 25896  cloudflared tunnel --url http://localhost:8787 --metrics 127.0.0.1:8788 …
日志累计：72 × Unable to reach the origin service … dial tcp [::1]:8787: refused
```

原因在控制台的**复用判据**（`dashboard/src/stack/hub.ts::stepCloudflared`）：

```ts
const edgeReady = await tunnelEdgeReady(prev.metrics)
if (edgeReady || (await httpOk(`${url}/ping`, …))) return url   // ← 短路或
```

`||` 短路 ⇒ **edge 在线就原样复用，从不看 origin**。于是把 `--url` 改对之后，已经跑起来的
那条旧隧道照样被复用，节点继续吃 502 —— 现象长得像「代码没改对」，实际是「改对了但没换进程」。
（顺带一个观察：这个 `|| ping` 其实是死分支，edge 未就绪时穿隧道 ping 几乎必然也失败，
整条判据等价于只看 edge。）

修法第一步是把判据抽成**纯函数**（不探网络，因此不 spawn cloudflared 也能钉死）：

```ts
// ✗ 首版（当天即回退，见下）
export function tunnelRestartReason(prev, want): 'origin' | 'options' | null {
  if ((prev.originUrl ?? '') !== want.origin) return 'origin'
  if ((prev.cfProtocol ?? 'auto') !== want.protocol) return 'options'
  return null
}
```

**这一步走反了 —— 当天就回退，值得单独记。** 它把「发现漂移」直接翻译成「杀旧起新」，而
`kill + respawn` 对 quick tunnel 意味着**换域名**：CF 不允许重新领取同一 hostname，所以域名是
**一次性凭据**。现场后果是：控制台一次心跳式重启把 `…trycloudflare.com` 换掉，所有把 hub url
写死在 notebook cell / 配置 / 已部署节点里的服务**同时失联，且不可逆**。用户当场下了硬指令：

> 不要乱重启 hub 的 cloudflared tunnel！！！！很多服务都在连接原来的 hub url，重启后就连不上了！！！

所以最终判据是**保域名优先**（`hub.ts::tunnelReuse`）：

```ts
export function tunnelReuse(prev, want, edgeReady) {
  const drift = /* origin / options / null —— 只用来报警 */
  if (!edgeReady) return { act: 'respawn', drift }   // edge 走了 = 这条隧道已无路可走，没有可保的域名
  return { act: 'reuse', drift }                     // ★ edge 在线 ⇒ 永远复用，漂移只 warn
}
```

三处的分工因此变得清楚：

| 信号 | 处置 | 理由 |
|---|---|---|
| `edgeReady === true` | **复用**（漂移只 `warn`） | 隧道是本机与全网之间的唯一凭据；杀了 = 断所有人 |
| `originUrl` / 选项不一致 | 只 `warn`，附「要生效请人显式停止→启动，并通知各处改 hub_url」 | 「该报警」≠「该杀」 |
| `edge` 掉线 | 重建，日志明写「⚠ 域名会变，外部节点需重填 hub_url」 | 此时域名本来就拿不到流量，无可保 |
| 穿隧道 ping 失败 | 只当诊断，不触发任何动作 | 多半是出网/hub 侧劣化，拿它换域名代价荒谬 |

配套：① `originUrl` 成为账本字段（`core/types.ts`），每次 spawn 都写
`http://127.0.0.1:<sharedHubPort>`，**只为报警**；② 第六个 spawn 点
`nn-training/hub/tunnel_ab_probe.py` 也改成 `127.0.0.1`。

### 单测

`dashboard/tests/tunnel-reuse-origin.test.ts`（新，9 例）：判据表 6 例（一致 ⇒ 复用无漂移 ·
仍写 `localhost` ⇒ **仍复用** + `drift=origin` · 缺 `originUrl` ⇒ 同上 · hub 端口改了 ⇒ 同上 ·
选项变了 ⇒ **仍复用** + `drift=options`）+ edge 掉线 ⇒ `respawn` 2 例 + spec 与内联 spawn 两条
路径的 `--url`/`--metrics` 字面量对账 + **结构断言「复用分支里 `killPid` 只许出现一次」**
（谁再把「漂移就重启」加回来，这条先红）。真进程行为仍由 `single-hub-tunnel` /
`views-cloudflared-health` 守。

`tests/remote/test_rollout_relay.py` +3：网关码必须换路由且不记 route · 死因行带 `server=cloudflare`
与机读码 · `RelayChannel.hub_url` 跟随端口改写（并钉 `direct`——扫描只验过直连那条）。
`tests/remote/test_rollout_node.py` +1：**整条 `run()`** 跑一遍（假通道把端口改到 `:2096`），
断言注册**和**注销都打 `:2096` —— 只有真跑才能证明「改一处、四处跟随」。
`dashboard/tests/training-multi-course.test.ts`：`cloudflaredSpec` 断言 `http://127.0.0.1:<hub>` 且**不得**
出现 `//localhost:`。`nn-training/tests/remote/` 全量 2610 例绿。

**真机复测（根因④修完）**：新进程 `Settings: … url:http://127.0.0.1:8787`、日志 `::1` 计数 **0**；
`:443` / `:2096` / `:2083` 无 token 各 **401**、带 token 各 **200**，0 个 502。

### 边界

* 绑定面没动：hub 仍只绑 `127.0.0.1`（隧道回源本来就是本机），改的是**回源怎么写地址**。
* `localhost` → `::1` 这条在 Linux 云机上同样成立（`Bun.serve` 缺省绑 `0.0.0.0`，不带 v6），
  所以节点侧 `--url` 一起改了，不只修 DSW。
* 备用端口回退仍由 `probe_hub` 决定；本节的 ②③ 只是让它「改完能交出去」「坏腿不粘住」。
* 隧道重开必然换域名（quick tunnel 语义）⇒ 节点的 `CFG.hub_url` 要跟着改；这不是本节能消掉的成本。

决策 → `DECISIONS.md §2026-11-19-goalnn-cloudflared-origin-ipv4`。

## §167 全量门禁 e2e eval 族「同秒 workers-gone / 30s 零局」：eval 池缓存了 `eval_arbiter()` 的旧实例（2026-11-19）

**症状**：全量跑（xdist）里 e2e 的 eval 用例**每次红不同一条**、单跑恒绿：`test_it_eval_deferred`
（I7 eval round never dispatched）、`test_it_eval_post_ppo_weights`（teardown「I10 2 eval games landed
(got 0)」）、`test_it_mixed_cluster_rollout_pauses_new_eval_grants_but_keeps_inflight`、`test_eval_local_gate`
（读不到 `eval-local/dist-agent-meta.jsonl`）。同一秒现场：`dispatch 6 … -> [(node,2)]` 紧跟
`收工（worker 线程归零，未全落盘 0/6）【workers-gone：剩余待派 6（从未派出 6）、在飞 0】`；
本机腿版本则是 30s 零局 + `window`。

**根因**：`EvalExecutors.__init__` 把 `eval_arbiter()` 的**实例**缓存进 `self._arb`，而
`trainer/eval_dispatch.py` 每轮现取单例再 `register(rnd)`。`tests/trainer/test_eval_dispatch_resilience.py`
与 `test_eval_drain_dedup.py` 的夹具调 `reset_eval_arbiter()` **换掉进程单例** ⇒ 池线程守着旧仲裁器
（永远看不到新登记的轮）⇒ `take()` 恒 `None`、一张牌也发不出去。单跑不在同一个 xdist worker、
单例没被换过，所以恒绿。同现象还有第二个坑：池线程把 `take() is None` 当退出信号，而
`_resize_locked` 看到它 `is_alive()` 就把 `stop` 清掉、判「不缺人」不补线程（TOCTOU）⇒ 线程卷尾退出后
`active()` 归零、`supervise_round` 同秒判 `workers-gone`。

**修**：① 池子默认**每次现取** `eval_arbiter()`（显式注入的替身照旧钉住）；② 线程寿命只由
`stop`/`_closed` 决定，空闲（`take()` 回 `None`）按 `IDLE_POLL_SEC=50ms` 重问；③ `supervise_round`
在 `workers-gone` 与窗口到期两条收工路各打一行现场读数（`pending/inflight` + 每节点
`active/slots/routed` + `local: active/slots/ok/spawned`）——「没牌」和「没线程」从此不用猜。

**验证**：两条护栏都在旧行为上确认过红（`test_pool_follows_a_replaced_arbiter_singleton`、
`test_pool_thread_survives_brief_idle_so_a_new_round_still_has_a_consumer`）；
`NN_GATE_NPROC=4` 全量多轮绿（6257 passed / 10 skipped）。

**否决**：① 给 `supervise_round` 加「启动宽限」（治标，宽限过后照样零局）；② 让 `reset_eval_arbiter()`
不换实例（拿掉用例间隔离）；③ 在 `_resize_locked` 里加「准备退出」标志位（两个循环各加一份收尾协议，
比「线程不自杀」复杂）。

## §166 `_send` 的 timeout 是**跨路由总预算**，不是每条路由一份（2026-11-19）

**一句话**：两条路由都黑洞时，一拍只烧一个 `timeout`（不是两倍），且兜底不被饿死。

### 现场读数

2026-11-19 隧道被打黑那 20 分钟：节点每拍固定 **70.4s** = 35s（`poll_wait + 15`）× **两条路由**
（`inherit` + `direct`），6 条道一起空转 ⇒ 失败计数 10 → 80（≈5 次/分）、恢复检测被拖慢一倍。
原来的实现里 `timeout` 是**逐路由**传给 `http_pool.request` 的，`_route_order()` 有两条就自然翻倍。

### 裁定

`_send(timeout=T)` 先算 `deadline = now + T`，每段拿 `剩余 - ROUTE_MIN_SLICE_SEC × 后续路由数`
（下限 `ROUTE_MIN_SLICE_SEC = 12s`）⇒ 两段之和 ≈ T。

两件不能弄反的事：

1. **不能均分**（T/2 = 17.5s）：长轮询自己就要挂 `poll_wait`（20s），均分会把**健康路由上的
   正常空拍**切成假超时 —— 首段必须留够 `poll_wait + 余量`。
2. **兜底不能被饿死**：首段失败得快（连接被拒 / 502）时省下的时间要留给兜底，
   健康的兜底仍能跑完一次完整长轮询。

代价：若首段是「慢慢超时」（23s 用光）而兜底其实健康，兜底只拿到 12s（< `poll_wait`）⇒
这一拍返回空、下一拍重来。不会丢任务（`_poll` 的空拍本就是正常分支），只是多一次往返。

### 护栏

`tests/remote/test_rollout_relay.py::test_send_budget_is_one_timeout_across_routes`：
假时钟 + 假 `http_pool.request`（每段把拿到的预算“烧光”再抛 timeout），断言总墙钟 ≤ 一个
budget、两条路由都试到、每段 ≥ `ROUTE_MIN_SLICE_SEC`。

---

## §165 撤销 hub 的 HTTP/1.1：隧道 origin 面复用连接会被一条坏响应永久毒死（2026-11-19 现场事故）

**一句话**：`hub` 的 origin 面（cloudflared → `localhost:8787`）**必须**每条响应后关连接。
节点侧的池化照旧 —— 被复用的对端是 **Cloudflare edge**，不是 origin。

### 现场（12:34 → 13:01，DSW 节点 `polls` 停在 469 / `served` 438，产出冻结在 380 局）

| 时刻（本地） | 事件 |
|---|---|
| 12:34:10 | hub 重启，吃到工作树里的 `protocol_version = "HTTP/1.1"` |
| 12:41:48Z(=本地 12:41) | cloudflared：`Unable to reach the origin service … malformed HTTP status code "HTML>"` |
| 12:41:50 | 节点：`relay 轮询失败 … HTTP 502` |
| 12:42:42 | cloudflared：`readfrom tcp 127.0.0.1:4011->127.0.0.1:8787 … use of closed network connection` |
| 12:44:50 | hub 日志里**最后一条** `via=cf` 请求（`_poll?wait=20` 200） |
| 12:47:14 起 | 节点每拍 `70.4s`：`inherit=timeout；direct=timeout`，errors 10 → 80（≈5 次/分 = 6 道 / 70s） |
| 13:03 | hub 仍健康（11 线程，jobs/admin 正常）；隧道也活着（从本机打 `:2083/healthz` 1.2s 到 hub） |

**判读**：hub 没死、隧道没死，死的是「cloudflared → hub」那条**被复用**的连接。
`socket` 复用下只要有一条响应没写完整（`_send_body` 停滞、头部已发之后抛异常、
`ConnectionError` 提前退出），下一个响应就会被当成上一条的**残片**去解析 ——
`malformed HTTP status code "HTML>"` 正是「读到上一条响应体的尾巴」。
1.0 的「响应完就关」让这种半写**不可能穿越到下一条请求**；1.1 把它变成永久失同步，
于是 cloudflared 的那条 origin 连接挂死，之后 relay 的请求**一条都到不了 hub**
（节点侧自然看到两条路由全 timeout；70.4s = 35s × 2 条路由）。

**节点侧不是肇事者**：那次 cell 跑的是 HEAD `54d0718`，里面**没有**池化代码（本次改动全部
还在工作区未提交）—— 但这也说明「节点新代码 + hub 1.1」的组合从未被测过，而 hub 1.1 是
唯一真正上线的东西。

### 裁定

* **hub 保持 `HTTP/1.0`**（`HubHandler` 不设 `protocol_version`），并把「别设」的理由写进类注释。
* **节点侧池化保留**：`_poll`/`_post_reply` 仍走 `common/http_pool`（thread-local、每请求 timeout、
  `no_proxy` 给 direct 腿），`close_thread()` 仍要在道退场时调。收益本来就是**客户端 ↔ CF edge**
  那一段（省 TLS 握手 ~0.5s/局），origin 是不是 1.1 与它无关 —— 那一段是 127.0.0.1 本地回环，
  省下来的是 0.2ms 级，不值一条隧道的稳定性。
* **护栏**：`tests/hub/test_hub_origin_close.py` —— 读完后 `resp.will_close` 必须为真、
  `conn.sock is None`（服务端主动关），且响应仍带 `Content-Length`。谁把 1.1 加回来，这条就红。

### 运维：这类挂死怎么恢复

`cloudflared` 的 origin 池一旦挂死不会自愈（客户端超时不会把它唤醒）。恢复顺序：
**重启 hub**（丢掉 1.1）→ **重启 cloudflared 或重跑 DSW cell**（丢掉那条被毒死的隧道连接）。
判断「是不是这一类」的两条读数：hub 日志里 `via=cf` 彻底停摆**而**本地/`/admin/*` 照常；
节点侧每拍固定在 `wait+15` 的两倍（70s）。

---

## §164 relay 的连接复用：hub 升 HTTP/1.1 + poll/reply 走长连接池（2026-11-19）

> ⚠ **①（hub 升 1.1）与 ③（`close_connection`）已被 §165 撤销** —— 保留原文只为记录
> 当初的推导；现行结论看 §165。②（节点池化 + `no_proxy`）与 `stats_line` 的池读数仍然有效。

**一句话**：一条道一个 TLS 会话到底，不再每拍重建 TCP+TLS。

### 现场的两笔死时间

节点每完成一局，固定要付两笔**与算力无关**的往返：`_post_reply`（回执）新建一条连接，
下一次 `_poll` 再新建一条。urllib 不发 keep-alive，hub 又是 `HTTP/1.0`（`BaseHTTPRequestHandler`
的默认值）⇒ 每条响应之后服务端**必然关连接**，客户端的池也只能一拍一建。真机读数是
隧道单程 ~0.5–0.7s（预检 `_poll?wait=0` 1074ms、注册探活 860ms 都是**建连 + 一次往返**），
所以每局白扔 ~0.5–1.5s —— 在 `wall=6.6–7.9s/局` 里占到 10–20%，而这部分被算进了
「hub pending 里等道」（§163）。

### 三处改动

**① hub 说 HTTP/1.1**（`hub/http_face.HubHandler.protocol_version`）。原先没设，就是 1.0。
前提是**每个响应都带 `Content-Length`** —— 全仓写头入口只有 `respond_json` 与
`_send_headers` 两处（都先算长度再 `end_headers`），流式 body 也先声明总长 ⇒ 可复用。
反向风险写在类属性注释里：将来谁加一个裸 `send_response`，客户端会被挂到超时。

**② 节点 poll/reply 走 `common/http_pool`**（thread-local、每请求 timeout、代理/竞速/异常语义
与 urllib 对齐）。`_open`/`_route_open` 的**路由回落**判据原样保留：`inherit` 撞不上就换
`direct`，4xx/5xx 仍算「路由通了」不切换。`direct` 那条腿用新增的 `no_proxy=True`（池键里
带着代理 ⇒ 两条路由各自一条连接，不串味）。预检（`probe_hub` / `_probe_one_route`）仍然
一次性走 `_route_open`：它要的是「这条腿通不通」，不该占着道。

**③ 道线程退场关自己的连接**（`http_pool.close_thread()`，不动统计）。不关的话，hub 侧那条
1.1 连接会一直挂着一个 handler 线程，cell 重跑（`stop_stale_links`）时越积越多。

顺手补的两处：`stats_line()` 末尾加 `pool={reuse}复用/{connect}建连（率）`（现场读数：
建连 ~16 条之后复用率应当贴近 100%）；对端提前断开（`ConnectionError`）的两个分支补
`close_connection = True` —— 1.1 下 handler 会回头读下一请求，读一条死 socket 就是一段
`socketserver` 的 traceback（`test_hub_client_gone` 抓到的正是这个）。

### 被否决

* **在 1.0 上手写 `Connection: keep-alive`**：那是事实标准而不是规范，还得自己接管
  `close_connection` 与响应定长两件事 —— 等于手写半个 1.1，收益一样。
* **另写一套 relay 专用客户端（httpx/自管 TLS）**：多一份代理/竞速/超时真相，且本仓库
  `common/http_pool.py` 就是为此存在的（`NODE_HTTP_POOL=0` 还是同一条逃生口）。
* **HTTP/2 / 多路复用**：hub 是 stdlib `ThreadingHTTPServer`，换协议栈的代价远大于这一格收益。

### 验证

反证用例先红后绿：把假 hub 降回 1.0 ⇒ 6 拍长轮询打出 **6 个客户端端口**
（`test_lane_reuses_one_tcp_connection`），1.1 下恒为 **1**；`test_hub_keepalive` 同一条
`HTTPConnection` 连发两次 200 并断言 `Content-Length`（该用例已按 §165 反向重写为
`test_hub_origin_close`）。门禁：`tests/hub` **615 passed**、
`tests/remote + tests/common` **2434 passed / 1 skipped**、ruff / mypy 3 源文件、LOC 与文本断言
预算（1502 / 1092 未动）。

**真机生效**：节点随 clone 更新；**hub 必须重启**（协议版本是进程级类属性）。

## §163 relay 的道数 = 算力并发（2026-11-19，DSW 现场：6 条道把 16 worker 的节点腰斩）

**读数来源**：hub 日志 `tmp/hub-server.out`（06:38 重启，覆盖 09:40–11:24 的整个会话）＋
节点自报的 `relay polls/served/errors` 行＋trainer 的 `[dist] node dsw` / `node order` 行。
节点侧日志是用户贴的那份 notebook 输出。

### 现场

| 时刻（节点自报） | polls | served | served/polls | 备注 |
|---|---|---|---|---|
| 10:00:55（20.1min） | 1155 | 1014 | 88% | 43 局/分 |
| 10:40:55（60.4min） | 3393 | 3012 | 89% | errors=18（CF 抖） |
| 11:20:55（100min） | 5260 | 4541 | 86% | 29 局/分 |

`served/polls≈89%` 的含义很硬：**每条长轮询返回时几乎总带着一条活**（空拍才会等满
`wait=20`）。6 条道 ÷ 624s 做 606 次轮询 = 每道每拍 6.2s，其中 ~5.5s 花在
`_forward` + 回执上 ⇒ 通道是满载的。

同一时段 trainer 的读数（`tmp/trainer-cluster.log`）：

```
[dist] node dsw: online, concurrency=12（config=12 workers=16 cpus=8）
[dist] node order: … dsw wall=7.9s/局 n=50 …
```

hub 侧 burst 的峰值是 **95–108 局/分**（`v1/task` 200：09:56=95 · 10:15=85 · 10:54=108 ·
11:11=101）；6 条道 × `60/3.7s` = **97 局/分**，正落在实测区间里。⇒ 单局算力约 3.7s，
节点能跑 12–16 并发，**传输层只给了 6**：trainer 看到的 `wall=7.9s` 里有一半是
hub `pending` 队列里等道的时间（`CALL_TTL=180s` 内还在预算里，所以不会报错，只是白等）。

另一条与节点无关、但读数上容易误判的事实：产出是**周期性 burst**（09:47–49、09:55–57、
10:06–08、10:15–17…），burst 之外 rollout 只有 20 局/分 —— 那是训练循环在跑 PPO 更新，
节点本来就该闲着。**不要拿「30 分钟均值 44 局/分」去判节点算力**；要判就看 burst 峰值。

### 三处修法

| 件 | 改 | 为什么 |
|---|---|---|
| `remote/rollout_relay.py` | `RelayChannel(workers=...)` → `RelayLink(workers=)`，`max(POLL_WORKERS=6, agent_workers)` | 道数就是「hub→节点同时在飞请求」的上限（一条线程一次驮一条）；6 条道把 16 worker 腰斩成 6 并发 |
| `remote/rollout_node.py` | `RelayChannel(..., workers=workers)` | 把 agent 的真实并发传进传输层，别让传输层决定算力 |
| `remote/rollout_relay.py::_deliver` | 回执 3 次短退避重试（0.5/1.0s），4xx 不重试 | 现场 10:31:52 一次丢三条回执（CF 502/530）；丢一条 = 一整局白跑，hub 侧 `CALL_TTL=180s` 内重发幂等（迟到的按 rid 记 `late`） |
| `hub/http_face.py::log_message` | 一行一次 `write`（加 `_log_lock`） | `print()` 是正文/换行两次写，并发下粘成 `… 200 -[11:24:05] [hub-server …] "GET …"` —— 这份日志正是排查 relay 的唯一入口 |

### 稳定性读数的边界

* **36.1s 的轮询超时**（10:07:58）：`_poll` 的 socket 预算是 `wait+15=35s`，隧道丢了响应就烧满。
  6 条道时这一条占 1/6 通道 ~36s；16 条道后同样故障只占 1/16 —— 加道本身就是这档故障的稀释。
* **注册 422 / 30s 退避**（09:40:53）：hub 的注册门打 `/v1/ping` 得 502（agent 还没监听），
  不是 relay 坏了；节点在 30s 后重注册成功。这条**本次未改**：真因是 agent 启动慢，缩短退避
  只会在 agent 未就绪时多打几次必然 422。
* **`v1/result` 404**（每 10 分钟 11–41 条）：是竞速 fanout 的输家副本（`task lost on node`），
  trainer 自己会丢；不是节点丢包。

### 验证

`tests/remote/test_rollout_relay.py` +4（道数跟随 workers / 502 两次后成功 / 401 不重试 /
三次失败只记一行）· `tests/hub/test_hub_auth_d9_order.py` +1（一行一次 write）·
三个文件 mypy + ruff 干净、`tests/remote/test_rollout_node.py` 全绿。

**未验证**：真机复测（节点代码随 clone 更新，需重启 DSW cell；hub 需重启才吃到日志原子写）。

## §162 Paddle 后端支持 PPO lazy loader（2026-11-18）

**现场**：生产缺省已在 2026-11-17 切成 `ppo_loader=lazy`（§156），但 Paddle worker 的
`remote/paddle_env.check_ppo_loader` 仍按 P3 初期的边界**响亮拒收**：

```
job c8b71ec9fa47755d REJECTED: job …: paddle 后端不支持 ppo_loader='lazy'
（P3 lazy loader 只接了 torch 路径）——请把该 job 发到 torch worker
```

`g6-speed-c1` 这类课程在 AI Studio / Paddle 节点上因此一局未训。本次把 lazy 接到 Paddle 双生，
**删除**该拒收函数与整条路径（`check_device` 的 torch-only 设备闸保留）。

**接线（一处判据，两核共用）**

| 件 | 改动 |
|---|---|
| `remote/train_common.load_ppo_episodes` | 新增：`ppo_loader` 的**唯一分派点**（eager 逐字节旧 `np_core.load_episodes`；lazy 由 manifest 显式声明），torch / Paddle 两核都调它 |
| `remote/train_core._run_training_core_paddle` | 改用共用分派；`lazy=` 取装载器自身的 `chunks.lazy`（不重读 manifest） |
| `worker/ppo/engine_paddle` | 新增 `lazy=` 参数与 `tensored_batch`；lazy 跳过 `require_corpus`/全量 `tensored_chunks`，每步只搬当前 minibatch；`_ref_logprobs` 抽出，eager 预计算 / lazy 首次使用共用同一份校验 |
| `remote/paddle_env` | 删除 `check_ppo_loader` |

**语义与 eager 的逐位关系**：与 torch lazy 同一套契约 —— shard 顺序/行序/`per_stage_quota` 截断点/
adv・ret 归一/全局 permutation 都由 `LazyCorpus` 复刻；Paddle 侧只是把 `torch.from_numpy(...).to(device)`
换成 `paddle.to_tensor(...)`（只读数组先复制），kickstart ref 冻结 ⇒ 预计算与首次使用现算数值相同。

**证据（本机 2026-11-18，paddle 3.3.1）**

* `tests/worker/test_ppo_lazy_loader.py` +3：分派器透传 `loader/mb/per_stage_quota`（缺键 eager）；
  Paddle eager/lazy 同 seed 最终权重**逐字节一致**、统计量 `abs=1e-12`；lazy 逐批 4 次
  `(8,C,B,B)` 且 `tensored_chunks` 被调用即失败。
* `tests/remote/test_train_core_split.py`：`__code__.co_names` 钉住 Paddle 核引用
  `load_ppo_episodes`、不再引用 `load_episodes` / `check_ppo_loader`（不读源码文本）。
* `bash tools/githook/nn-python-gate.sh`：ruff / mypy 941 文件 / **6232 passed, 10 skipped**。

**层号**：`remote.train_common` L2 → **L3**（延迟 import `worker.ppo.lazy_corpus`(L2)，拓扑秩 = 1+2）；
`remote.train_core`(L4) 不变。账本与模块 docstring 已同步。

**未完成**：Paddle GPU 真机的 35×20 H2D/update 墙钟与显存余量（本机 CPU 只能证数值等价与「不上全量
副本」）；判据 = 同一 job 在 torch / Paddle 节点各跑一轮，比较 `wire` 行与 `loader=lazy peak=…`。
回滚 = job 显式 `--ppo-loader=eager`（Paddle 旧路径逐字节不变）。

## §161 relay 预检加第四条判词 `cf-blocked`：两条对照才分得清「按域名掐 / 只有 CF 被掐 / 整机被掐」（2026-11-18）

**现场**（DSW 第三次，20:16–20:21）：`TCP` 两个 v4 全 `ok`、`TLS` 两个地址全 `timeout`，而唯一的对照
`api.trycloudflare.com` **也** `timeout` ⇒ 判词落到 `tls-blocked`：「到 CF 边缘的 TLS 被中间层丢弃：
用 `CFG.net_proxy` / 换非 CF 入口 / 换机器」。

**但这一步推理本身就是错的。** `api.trycloudflare.com` 与 hub 域名**同属 `trycloudflare.com` 后缀**；
封锁若不是「整家 CF」而是「按 `trycloudflare.com` 这一段掐」，对照必然一起卡 —— 于是判词把
**最便宜的那档（换个域名：同一边缘，hub 一个字节都不用动）**从选项里抹掉，直接把人推到最贵的一档。
§159.3 的「边界」已经预告过这件事（「对照主机只覆盖 CF 这一条路径 … 否则 `sni-blocked` 会误报」），
这次现场就是它兑现的样子。

**修法 = 两条用途不同的对照**，仍在**同一个 `TLS_PROBE_SEC` 预算内并行**（多问一家不加预算）：

| 对照 | 它回答的问题 | 通了意味着 |
|---|---|---|
| `CTRL_HOST = cloudflare.com` | 同一边缘、**不同注册域**的握手通不通 | 封锁按域名/SNI ⇒ **换个域名最便宜** |
| `CTRL_HOST_NET = registry.npmmirror.com` | **完全不在 CF 上**的站点通不通 | 本机 TLS 出网是好的 ⇒ **只有 CF 这家的边缘被掐** |

| hub 握手 | `cloudflare.com` | `registry.npmmirror.com` | `kind` | 修法 |
|---|---|---|---|---|
| 无应答 | ok | ok | `sni-blocked` | 换域名（自有域名 + 命名隧道，hub 不动） |
| 无应答 | 卡 | ok | `cf-blocked` | 非 CF 入口（自有域名反代 / 内网直连 / tailnet）或 `CFG.net_proxy` |
| 无应答 | 卡 | 卡 | `tls-blocked` | 代理 / 换机器 |
| 无应答 | 问不到（DNS 空） | ok | `sni-blocked` | 只说得了「这个域被掐」，不升格成「整家 CF」 |

人读行随之变成
`… ｜ TLS=104.16.231.132 timeout（握手无应答）；对照 cloudflare.com=timeout（1 个地址一致）,registry.npmmirror.com=ok:TLSv1.3（1 个地址一致） ⇒ …`

**单测**：`test_rollout_relay.py` 21 → **25** 例（`cf-blocked` 与 `tls-blocked` 分开 / 对照①问不到时不升格 /
两条对照的读数分别进 `facts["tls_ctrl"]` / `facts["tls_net"]`）。判据仍只钉 `facts["hint"]` 这类结构化字段，
**文本断言 +0**（护栏仍 1502）。

**边界**：`registry.npmmirror.com` 取的是「中国大陆云机上确实可达」的代表，换机房就跟着换；
`cloudflare.com` 必须与 hub **同一边缘**，否则 `sni-blocked` 又会误报（与 §159.3 同一条约束）。
notebook 的排查表由「对照卡/通」两行拆成三行（`cloudflare.com` 通 / 它卡而非 CF 通 / 两个都卡），
并顺手删掉表里重复的一次 `refused/unreachable` 行；curl 复核也换成 `hub / cf-other / non-cf` 三条。

## §160 两块在线盘开机供给 bun（replay → npy 的转换运行时）＋持久缓存（2026-11-18）

**用户口径**：「`battle.cloudflared.ipynb` 与 `battle.tailscale.ipynb` 环境启动后，需要先安装 bun，
以执行 replay 到 npy 的转换。需要像 rollout 一样，定义安装文件的持久化位置，避免每次新会话都下载。」

**为什么现在需要**：`corpus_fmt=replay`（2026-11-17 起默认）把 `replay.json` 下给 worker，
obs/scalars/extra 由 `remote/replay_corpus` 的转换器在 **worker 进程里**重建；运行时顺序是
**Bun 优先**、Node 兜底（`resolve_js_runtime`）。两块在线盘正是收 `kind=ppo` 的盘 ⇒ 没 bun 就
每个会话都退到 Node（1.15× 慢，且两套运行时口径）。

**落点（一处实现，两个调用点）**

| 件 | 作用 |
|---|---|
| `remote/rollout_node.ensure_bun(cfg, log, *, code_dir=)` | 薄公开入口：转调既有 `_ensure_bun`（候选 / PATH / 镜像 / 退避 / **持久缓存** `_bin_cache_dir`），**不另写**第二份装机 |
| `remote/notebook_runtime.ensure_replay_bun(cfg, log)` | 开机供给：`run_notebook` 的**第一件事**（先于设备解析与任何 worker spawn）；无 `code_dir` 的宿主（单测/嵌入）直接跳过；装不上只记一行「回落 node」 |
| `remote/notebook_boot._push` | tailscale 的 push 在 `run_notebook` **之前**就 `spawn_full_worker_server` ⇒ 自己先供给一次（worker 子进程继承 PATH） |
| `ipynb/battle.{tailscale,cloudflared}.ipynb` | `CFG.bin_cache_dir` 口子（空 = 按平台持久根自动探测）+ cloudflared push-first 兜底「先供给再 spawn」（cell 里只调模块，不内联装机） |

**持久缓存口径**（与 `rollout.ipynb` 同一份）：显式 `CFG.bin_cache_dir` / env `BATTLE_BIN_CACHE`
优先，否则按 `PERSISTENT_ROOTS` 探测第一个存在的根 —— DSW `/mnt/workspace` · AI Studio
`/home/aistudio` · Kaggle `/kaggle/working` · Colab `/content`，缓存子目录 `.battle-bin/`
（`bun` 与 `cloudflared` 平铺）。命中时先跑 `--version` 验架构/坏档，通过才复用（跳过一次下载）。

**顺序（代理）**：tailscale 链的供给点在 `tailscale_boot.ensure()` 之后（之前没有代码根，
`remote/` 不可用），下载因此包在 `_public_net()`（= `platform_net_env()`）里 —— 与 cloudflared
那条腿已知做法相同；cloudflared 链没有代理注入，无需还原。

**护栏**（`tests/remote/test_tailscale_boot_bun.py`，12 例）：① 四个在线模块里不许出现安装机制
字面量 `bun.sh/install`（一份实现）；② 供给必须早于 `run_pull_worker` / `run_push_worker` /
`spawn_full_worker_server`（AST 调用顺序）；③ 两块盘的 `CFG` 必须有 `bin_cache_dir`；
④ `ensure_replay_bun` 收不到代码根或装不上都返回 `""` 且不抛（monkeypatch 行为面）；
保留「`ensure()` 不碰 bun」「退役符号不回」「离线盘 + 采样节点仍有 bun」。文本断言口径不抬格。

**读数（2026-11-18 同日补）**：转换本身也把「用了谁、多久」打进 worker 日志 ——
开场一行 `replay 转换运行时：bun（<path>）· 档位=primary`（回落时 `档位=fallback` + 原因：
`bun 不在 PATH —— 开机供给未命中`），收尾一行
`replay 转换完成：N shard（复用 R），X.Xs runtime=bun workers=8 · 单 shard 均值 16.6ms / 最长 42.0ms …`
（复用轮报「全部命中标记（未跑子进程）」而不是 0ms）；job 级 bundle 行同样带上运行时
（`X.Xs bun → N shard`）。此前只有末尾 `runtime=node`，读者得先知道「本该是 bun」才看得出回落。

回落档**额外**一条醒目行（用户 2026-11-18：「避免长期静默慢 1.15×」）：

```
WARN replay 转换在 node 回退档：比 bun 慢约 1.15×（实测 22.1 → 25.4 µs/tick，plan/replay-corpus.plan.md D5）
—— 这台盘上没有可用的 bun。修法：让 bun 落进持久缓存（开机供给 / CFG bin_cache_dir / BATTLE_BIN_CACHE），
或把这门课改回 corpus_fmt=full
```

**每轮都打、不设 warned 位**：进程级去重会让长会话在日志滚过之后重新变回静默，而转换按 job/轮发生
（不是按 shard），一轮一行不会刷屏。上面那行说「发生了什么」，这一行说「代价 + 怎么修」——
能让人动手的是后者；主运行时（bun）档一条 WARN 都不打（`test_fallback_warns_loudly_and_primary_stays_quiet` 钉着）。

**边界**：`~/.bun/bin` 仍然每次会话丢（系统盘），本决定只保证「装过一次就落在持久根」；
版本漂移沿用既有 `bun patch differs … allowed (yellow)` 容差。

---

## §159 relay 连不上 hub 时「日志不能自证」：一次 DSW 现场的取证与四处修法（2026-11-18）

**现场（`node_id=dsw`，`link=relay`，`hub_url` 为公网 quick tunnel）**：注册循环，每 60s 重建一次、连挂 3 轮。

```
[13:55:25] relay 轮询失败（URLError）——2s 后重试        ← 同秒 6 条（=6 个轮询线程），每条静默 35s
[13:56:05] relay 未就绪（40s 内 hub 未应答长轮询）
[13:56:05] ★ 未注册：隧道 URL 未取到
[13:56:05] ★ URL : (未取到)
```

三条判词的**语义都不对**：`URLError` 一个词同时覆盖 DNS 失败 / 连接被拒 / TLS 失败 / 代理吊死 / 地址黑洞；
「hub 未应答长轮询」把「我这边的请求根本没出去」写成了「对方不回话」；「隧道 URL 未取到」在 relay 模式下
指的是本机 agent 端口（跟隧道毫无关系）。⇒ **日志把三种互斥真因压成一个词，现场无法自证。**

**取证（本机实测，非推断）**

| 观测 | 读数 | 排除了什么 |
|---|---|---|
| hub 隧道 `/relay/dsw/_poll?wait=2`（不带令牌） | `401 {"error":"unauthorized"}` / **1.2s** | 路由存在、hub 已升级、鉴权在工作 |
| `tmp/hub-server.out`（223MB）grep `/relay/` | **0 次** | 节点的轮询**一条都没到过 hub**（到过就必然留行，401 也记账） |
| 对照 `http://100.124.208.62:8787`（tailnet） | `401` / **0.1s** | 秒级应答正常 |
| 对照 `http://127.0.0.1:8900`（dashboard 端口，非 hub） | `404` / **0.0s** | **404 也是秒级** |
| 旁证：`dsw` 当天 12:56–13:27 自建 quick tunnel 并 `节点登记` 成功 | — | 到 CF 边缘这一跳是通的 |

⇒ 只有「地址黑洞 / 代理吊死 / 多地址串行超时」才会出现 35s 静默；DNS 失败、端口拒绝、404、530 **全是秒级**。
请求死在**节点出网这一段**，不是 hub、不是令牌、不是 hub 未升级。

**35s 是从哪来的（这次拿到了直接读数）**：对 hub 域名做 `probe_hub`，DNS 返回

```
2606:4700::6810:e784(v6), 2606:4700::6810:e684(v6), 104.16.230.132(v4), 104.16.231.132(v4)
```

**先给 2 个 IPv6，再给 2 个 IPv4**。`socket.create_connection` 的 `timeout` 是**每地址**的 ⇒ 串行 connect
墙钟 = N × timeout（`common/net_http.py` 模块头 2026-11-11 实测 16.24s vs 0.21s）。20s 的 poll 配 15s 的 connect
正好凑出观察到的 35s 档位。**这条与 `URLError` 合并后完全不可见** —— 日志里只有「失败」两个字。

**四处修法（都在 `remote/rollout_relay.py`）**

1. **死因可读**：`_err_text(e)` 把异常翻成 `timeout（…地址被黑洞、代理吊死或该端口不回话）` /
   `refused（对端端口没开 / 只绑了回环）` / `DNS 解析失败` / `TLS 失败(…)` / `HTTP {code}`；日志行补
   `hub={host:port}` 与实测耗时。首条打全文，之后每 `ERR_LOG_EVERY=10` 条汇总一次（治 6 线程同拍刷屏）。
2. **不再赌路由**：`_route_open` 两条腿**都竞速** —— `direct` 走 `racing_opener(no_proxy=True)`，
   `inherit` 走 `racing_opener()`；`_route_order()` 让上次成功的排第一；`_open()` 逐路由尝试，`HTTPError`
   视为**应答**（不换路由），全崩才 `raise RelayUnreachable`（继承 `URLError`，上层 `except URLError` 语义不变，
   `reason` 里带逐路由结论 `继承代理=timeout；直连=ok`）。
3. **决策前先预检**：`probe_hub()` 6s 内给出 `(ok, 人读一行, facts)`，`facts = {"host","port","dns","routes"}`，
   `routes[route] ∈ {"ok","http-401","http-404","fail"}`；失败时附判词「hub 未升级只会 404，不会超时」。
   `RelayChannel.open()` 在起线程**之前**打这行并 `pin_route()` —— 否则第一拍先撞错的腿，35s > `PORT_WAIT_SEC`，
   首轮直接判死（正是本次事故的形态）。
4. **横幅不再误导**：`rollout_node._banner_lines` 的 relay 分支改说「relay 通道没拿到 hub 的本机端口 —— 真因看上面
   『relay 预检』那行」+「relay 只需节点**出网到 hub**，不建隧道、不要入站端口」，**不再**把人指向不存在的
   cloudflared 日志。

**两处易错细节（都用真机读数钉过）**

- **端口判定不能用「有没有 `https://`」**：`http://1.2.3.4:8787` 会被读成 80，日志里就写成 `:80`（用例红过）。
  改用 `_host_port()`（`urlsplit` + 显式 `parts.port` 优先）。
- **回环 / `NO_PROXY` 目标只跑 `direct`**：否则本机 LAN 代理会把必然通的回环请求吊满 6s（实测某用例耗时 6.12s，
  超 5s 警告阈值）。判据 = `net_http.bypass_proxy(hub_url)`。

**验收**：`tests/remote/test_rollout_relay.py` 6 → **14** 例（不可达 hub ⇒ `last_error` 以 `direct=` 开头且仍是
`URLError`；首行日志含 `hub=host:port` + 耗时，之后 8 条静默；`_err_text` 三种死因互不混淆；`probe_hub` 对活 hub
给出 `routes`；预检结论被 `pin_route` 钉住；代理腿吊死时回落到 `direct`；`RelayChannel` 起不来时点名预检与 hub 主机）·
`tests/remote/test_rollout_node.py` +1（relay 横幅**不**提 cloudflared、且带出 `hub_url` 主机名）·
`test_source_text_assert_budget.py` 口径 A `1498 → 1502`（+4，把能结构化的（`facts["routes"]`、`.startswith`）
先结构化，只留确需看文本的 4 条）· `nn-python-gate.sh` 全绿（ruff + mypy + **6202 passed, 10 skipped**，150s）。

**边界（记账，不假装）**

- quick tunnel 域名**每次 hub 重启都变**；relay 节点的 `hub_url` 是**死值**，hub 换域名后必须重跑 cell，否则
  预检那行会稳定报 `timeout`/`DNS`（现在 6s 就能看到，不再是 40s 后的一句「hub 未应答」）。
- `rollout.ipynb` 的 `NO_PROXY` 合并目前只含 `CFG.hub_ip`，填 `hub_url` 时 hub 主机进不去 —— **未修**，
  但 relay 的 `direct` 腿已天然绕代理（`racing_opener(no_proxy=True)`），影响面已从「必踩」降到「无所谓」。
- `hub_url` **必须是公网地址**：tailnet / LAN 地址节点根本到不了（这一条已写进 notebook 的 CFG 注释）。

### §159.1 真机复跑（同日 15:23）：预检生效了，但暴露三个新问题

**现场（节点已拿到 `commit=bcce16b`）**

```
[15:23:55] 环境=local 通道=relay workers=8 磁盘=… node_id=dsw hub=已配置 reason-labor-…trycloudflare.com
[15:23:56] relay 轮询失败（URLError）——2s 后重试          ← ①**旧格式**，见下
[15:24:04] relay 轮询失败（URLError）——2s 后重试
[15:24:07] relay 预检 reason-…:443 → DNS=104.16.231.132(v4),104.16.230.132(v4),
           2606:4700::6810:e684(v6),2606:4700::6810:e784(v6) ｜ inherit=timeout ｜ direct=timeout
[15:24:07] ★ relay 预检不通 —— 上面那行是逐路由结论；通道仍会重试，但先修它再谈注册
```

**结论 1：这行旧格式日志不可能是 `bcce16b` 打的** —— `grep -r "2s 后重试"` 在整个仓库返回 **rc=1**
（文案已换成 `relay 轮询失败（hub=host:port，X.Xs）：…`）。⇒ 只有一种解释：**盘上/进程上还有一份旧代码在跑**，
最可能是 notebook 重启没杀掉的旧 `rollout-node` 子进程（两份进程的 stdout 混在同一个日志流里）。
⇒ 落地：启动横幅加 `pid=`，并新增 `_warn_if_node_id_taken()`（pidfile `<tmp>/battle-rollout-<id>.pid`，
别的 pid 还活着就打「先 kill 它」），**只告警不退出**。（⚠ 这一步当天就被用户口径推翻：见 §159.2，
`_warn_if_node_id_taken` 已换成 `reclaim_node_id` —— 不是告警，是**先清场再起**。）
⚠ 判活**禁止** `os.kill(pid, 0)`：Windows 上那是
`TerminateProcess`，会真把对方打死 —— 非 POSIX 一律保守当活着。

**结论 2：hub 侧此刻仍然完全正常**（本机复测）——隧道 `/relay/dsw/_poll` 不带令牌 `401 / 1.08s`；
hub 日志里 18 条 `/relay/` **全部**来自本机测试（`104.194.71.215` 经 CF、`100.124.208.62` tailnet、回环），
**节点一条都没到**。⇒ 字节没出 DSW，问题仍在这一段的出网策略。

**结论 3：两处判据不可靠，都修掉**

1. **`HTTPError` 一律算「路由通」是错的**。实测本机 LAN 代理对黑洞地址 `10.255.255.1:8787` 回
   **`HTTP 502` / 5047ms** —— 旧实现据此判 `ok=True` 并把代理那条腿**钉住**，接着每一拍长轮询都拿 502。
   ⇒ 新增 `GATEWAY_CODES = {502,504,52x,530}`：它们是「中间层到不了上游」，归 `gateway-<code>`，
   既不算通、也不进 `_pick_route`。`503` 故意不在内（hub 自己的磁盘熔断说明链路是通的）。
2. **`timeout` 一个词仍然分不清三件事**（IP 黑洞 / TCP 通但 TLS 被掐 / 本机没有 v6 路由）。
   ⇒ 预检**失败时**追加一层逐 IP 的裸 TCP（`TCP_PROBE_SEC=2.0`，**并行**，串行 4×2s 又是一份空白），
   输出 `… ｜ TCP=104.16.230.132:443 timeout,2606:…:e784:443 unreachable ⇒ 判词`，判词分四类
   `dns / blackhole / tls / unroutable`（`facts["hint"]` 是结构化出口，用例钉 `kind` 而不是措辞）。
   同时把两条路由的 HTTPS 预检改成**并行**：串行 = 2×timeout（实测 12s），而预检只要「通不通」。

**验收（第二轮）**：`tests/remote/test_rollout_relay.py` 14 → **17** 例（逐 IP 扫描存在且每地址有结论 ·
判词四类分叉 · 网关码不算通且不被钉住）· `tests/remote/test_rollout_node.py` +2（重复 pid 告警 /
自己的 pid 与死进程不告警）· 文本断言口径 A **不抬格**（把措辞断言全换成 `kind` / 返回值这类结构化判据，
仍是 1502）· `nn-python-gate.sh` 全绿。

**这条现场给下一轮的判据**：再跑一次若看到 `TCP=` **全是 `timeout`** ⇒ 整组 anycast IP 被黑洞，重试无用
（配 `CFG.net_proxy` 或换承载/机器）；若有 `ok` 而 HTTPS 挂 ⇒ 掐在 TLS/SNI（换域名或走代理）。
notebook 的排查小节已补上「在节点上自己复核」的三行 `curl`（`cf-api` / `hub` / `github` 对照）。

### §159.2 同一 `node_id` 只许一个消费者：cell 重跑**先清场再起**（同日，用户口径）

上面 §159.1 的结论 1 只能解释现象（「旧进程还在说话」），治不了它 —— 告警写进日志仍然要人去 `kill`。
用户当天给的口径是**动作**而不是提示：**「重复执行 `rollout.ipynb` 的 cell，应该把之前的所有进程杀掉，
再重新起新进程。」** 于是把守卫从「只告警」升级成「先清场」，分两半落地：

**① 跨进程（`common/node_report.reclaim_node_id`）** —— 节点启动第一步执行，返回被收掉的 pid（0 = 没有）。

* pidfile 从**裸 pid** 升级成 **`pid|身份`**（`<tmp>/battle-rollout-<node_id>.pid`）；
* **先 `SIGINT`**：对方的 `except KeyboardInterrupt` 会走 `finally`（`unregister` + 收 bun agent /
  cloudflared）。这不是客气 —— SIGTERM/SIGKILL 没有这个待遇，会留下**占着 `agent_port` 的孤儿**，
  新实例起来就用不了（`_start_agent` 绑不上端口）。`RECLAIM_GRACE_SEC=8` 还不退才 `SIGKILL`；
* Windows 没有可靠的 SIGINT（`CTRL_C_EVENT` 要求同控制台）⇒ 直接 `taskkill /F /T`（`/T` 连子进程，
  走 `common.proc.run_capture` 免得无控制台的父进程闪一块黑窗），且**不白等**那 8 秒；
* **身份核验是前置条件，不是可选优化**：pid 会被系统回收，给陌生进程递 SIGINT 最坏能打断一台机器上
  无关的训练 / kernel。`proc_identity(pid)` = Linux `/proc/<pid>/stat` 第 22 字段（启动戳；快、不起子进程），
  没有 `/proc` 的平台回落 `common.instance_lock.proc_cmdline`（Windows 走 wmic / 新机回落 PowerShell CIM）。
  **对不上就不动手**（判 pid 复用，打一行说明）；旧格式裸 pid（身份为空）同样只告警 —— 本次启动会把它
  重写成新格式，**下一次重跑即生效**。

**② 同进程（`remote/rollout_relay.stop_stale_links`）** —— 上一次 cell 若被**第二个 Ctrl-C 打在
`finally` 上**，`stop()` 没跑完，daemon 轮询线程就活下来了。两条通道同时轮询同一个 node ⇒ hub 的任务
随机分给两边、回执各走各自的 rid：**表面成功，实际一半结果来自旧代码**。daemon 线程只能在同进程收，
够不着它就只能靠表：`RelayLink.start()` 起线程**前**扫 `_LIVE_LINKS` 叫停遗留链接（只设停止位、
每条 `join` 上限 1s —— 硬等只会把新通道的启动一起拖住）。

**真机验收（本机 Windows，非推断）**

```
child pid=24552 identity='cmd:D:\…\python.exe -c "import time; time.sleep(120)"'
  | ⚠ 同一 node_id 的上一个节点还活着（pid=24552）—— 先收掉它再起新的 …
  |   pid=24552 已收线（它自己的 bun agent / cloudflared 随它的 finally 一起收掉）
reclaim -> killed=24552 用时 1.5s；child.poll()=1
```

反证两条同样实测：① 身份写成 `stamp:999999`（同一个 pid、对不上）⇒ `killed=0`、**子进程还活着**；
② 旧格式裸 pid ⇒ `killed=0`、只打告警。单测：`test_rollout_node.py` **5** 例（先 SIGINT / SIGINT 被无视
才 SIGKILL / pid 复用不动手 / 旧格式只告警 / 自己的 pid 与死 owner 静默）+ `test_rollout_relay.py` **2** 例
（扫 `_LIVE_LINKS` · `start()` 先清场再起线程）。门禁 `NN_GATE_SKIP_E2E=1` → **6079 passed, 10 skipped**。

**边界**：目标若是**上次会话的 kernel**，SIGINT 等于替它「中断那个 cell」—— 这正是用户要的效果，但所有
动作都以身份核验为前置，避免误伤同机的训练进程；`SIGKILL` 分支会留孤儿子进程，日志如实说「手动 kill 后
重跑」；同一个 kernel 里 cell 无法真正并发（Jupyter 排队执行）⇒ ②只覆盖「被双 Ctrl-C 打断」这条窄路。

### §159.3 第三次真机（同日 18:46）：`TCP 通而 HTTPS 不通` 还不够 —— 再切一刀到**裸 TLS 握手** + 对照主机

§159.1 那层「逐 IP 裸 TCP」在第三次现场给出了**决定性读数**，也第一次让故障自证到「不是地址黑洞」：

```
[18:47:05] relay 预检 reason-labor-deluxe-electric.trycloudflare.com:443 →
  DNS=104.16.230.132(v4),104.16.231.132(v4),2606:4700::6810:e684(v6),2606:4700::6810:e784(v6)
  ｜ inherit=timeout（…） ｜ direct=timeout（…）
  ｜ TCP=104.16.230.132:443 ok,104.16.231.132:443 ok,
        2606:4700::6810:e684:443 unreachable,2606:4700::6810:e784:443 unreachable
  ⇒ TCP 通而 HTTPS 不通 ⇒ 掐在 TLS/SNI 层（按域名的策略）：换 hub_url 的域名或走代理
```

两件事当场被钉死：① 两个 v4 地址的 **TCP 全通** ⇒ 不是黑洞、不是 DNS、不是「这台机器上不了网」；
② 两个 v6 地址 `unreachable` ⇒ DSW 没有 v6 路由（正常，不该当成故障来修）。

**但这条判词仍然一句话盖着三种互斥的修法。** `TCP 通 + HTTPS 无应答` 至少三种成因，分别指向
「换域名 / 修 hub / 换机器」——只差最后那一刀：

| 形态 | 本质 | 该改什么 |
|---|---|---|
| 握手就被丢 | DPI 按 **SNI** 过滤，或路径 MTU 黑洞（ClientHello 出得去、ServerHello 回不来） | 换隧道域名 / 换入口 |
| 握手成功、HTTP 无应答 | 隧道已死但域名还在 / hub 进程没跑 / 反代挂住 | **去 hub 机器**看服务与隧道 |
| 握手被顶替 | 中间层 MITM，证书链对不上 | 走代理并信它的根证书 / 换入口 |

⇒ 加**第四层：裸 TLS 握手**（`_tls_verdict` / `_tls_sweep`）：不发 HTTP，只问「握手能不能起来」。
`TLS_PROBE_SEC=3.0`（CF 边缘正常 ~150ms），多地址**并行**；`verdict ∈ {ok:<版本>, timeout,
err:cert:…, err:tls:…, err:conn:<errno>}`。

**再配一个对照主机，判词才真正分叉**：`CTRL_HOST = "api.trycloudflare.com"` —— **同一个 CF 边缘、
同一套泛域名证书**，但不带「隧道域名」那段随机前缀。问的就是「本机到 CF 边缘的 TLS 通不通」，
与 hub 的端口无关 ⇒ 对照恒用 443。

| hub 握手 | 对照主机握手 | `kind` | 结论 / 修法 |
|---|---|---|---|
| 无应答 | 也卡 | `tls-blocked` | 到 CF 边缘的 TLS 被中间层丢弃 ⇒ `CFG.net_proxy` / 非 CF 入口 / 换机器 |
| 无应答 | **成功** | `sni-blocked` | 按**域名/SNI** 掐 ⇒ 重建 quick tunnel 换域名（最便宜的一档） |
| 成功 | — | `app-stall` | 两层都通、只有 HTTP 不回 ⇒ 问题在 hub 那侧，别再查节点出网 |
| 证书/TLS 错误 | — | `tls-error` | 中间人在顶替对端 ⇒ 查代理根证书 / 换入口 |

对照主机的四个地址会把这一行淹掉 ⇒ 结论一致时压成 `ok:TLSv1.3（4 个地址一致）`。hub 与对照两条
探测**并行**（对照不该再吃一份预算，`TLS_PROBE_SEC` 一份就够）。TLS 层只在 `https://` 上跑 ——
`http://1.2.3.4:8787` 的裸握手必然失败，把它写成 `tls-blocked` 只会把人送去换机器。

**真机冒烟（本机 Windows，两条都实测，非推断）**

```
== ① 公网隧道（出网正常）==
ok=True
… ｜ inherit=HTTP 401（1656ms） ｜ direct=HTTP 401（1031ms）     （通了就不切 ⇒ 无 TLS= 行）
hint=None

== ② 本机裸 TCP 监听 + https（TCP 通、握手不回话）==
ok=False
… ｜ TCP=127.0.0.1:14033 ok ｜ TLS=127.0.0.1 timeout（握手无应答）；
  对照 api.trycloudflare.com=ok:TLSv1.3（4 个地址一致）
  ⇒ TCP 通、握手全无应答，而对照 api.trycloudflare.com 握手成功 ⇒ 按**域名/SNI** 掐…
hint=sni-blocked
```

②是**人为构造**的形态（本机监听只 accept 不说话），但它证的正是要证的事：同一台机器上
「hub 域名的握手被丢」与「到 CF 边缘的握手是好的」能分开 ⇒ `sni-blocked` 判得出来。

**对 18:46 那次的判读**：TCP 全通 + HTTPS 全超时，落在 `tls-blocked` / `sni-blocked` 之间，
**必须等 DSW 上跑出带 `TLS=` 与 `对照 api.trycloudflare.com=` 的新日志才能定** —— 对照也卡 ⇒
走代理 / 换非 CF 入口 / 换机器；对照成功 ⇒ 重建 quick tunnel 换域名就够。旧判词「换域名或走代理」
两边都指得对，但**成本差一个量级**，所以这一层值得加。

**单测**：`test_rollout_relay.py` +4 例（`tls-blocked` 对照也卡 / `sni-blocked` 对照成功 /
`app-stall` 握手成功 / `_tls_verdict` 两条真路径：只 accept 不说话的监听 → `timeout`、accept 后
立刻 close → `err:tls*`）。判据全部钉在 `facts["hint"]` / `facts["tls"]` / `facts["tls_ctrl"]` 上，
**不钉子串**（文本形态断言本层 **+0**，护栏仍在 1502）。

**边界**：裸握手不验应用层，`ok` 只说明「能握手」；对照主机只覆盖 CF 这一条路径，
hub 若换成非 CF 入口（自建反代 / 内网直连），对照要跟着换，否则 `sni-blocked` 会误报。
`__all__` 已导出 `TLS_PROBE_SEC` / `CTRL_HOST`，外部（现场脚本 / 烟雾用例）不必摸私有名。

### §159.4 第四次真机（同日 22:43）：换端口就通 —— 中间层只盯 443/8443，`2053/2083/2087/2096` 全回 401

§159.3 的判词（`sni-blocked`：按域名/SNI 掐）在第四次现场被**证实并收窄**。用户在 DSW 上直接跑
`curl`（`--noproxy '*'`），拿到三组读数：

```
B  https://<hub>:443                000  8.0s      ← 握手被丢
C  http://<hub>:80                  301  6.0s      ← 通，但 CF 强制跳 HTTPS（拿到回复了！）
D  https://<hub>:2053               401  2.7s
D  https://<hub>:2083               401  1.4s      ← 全通
D  https://<hub>:2087               401  1.98s
D  https://<hub>:2096               401  1.26s
D  https://<hub>:8443               000  6.0s      ← 也被掐
E  https://login.tailscale.com      000  8.0s      ← tailnet 这条路也不通
F  MODELSCOPE_NOTEBOOK_PROXY_URL=…   （不是 HTTP_PROXY，urllib/curl 都不吃它）
```

**四条结论，每条都排掉一层猜测**：

1. **`401` 是 hub 自己的鉴权应答**（不是 CF 边缘的）⇒ 那些端口上 **TLS + HTTP 整条链都通**，
   请求真的到了 hub。这不是「边缘回了个 4xx」，是端到端可用。
2. ⇒ **中间层不是「掐这台机器」「掐 CF」「掐这个域名」，而是「在 443/8443 上按 SNI 掐这个域名」**。
   同一台机器、同一个域名、同一个边缘，换个端口就通。
3. `C=301` 说明 **80 端口这一层没被拦**（能拿到 CF 的重定向），但 CF 对 `*.trycloudflare.com`
   强制 HTTPS ⇒ 80 端口不能用来承载 relay（除非改 CF 侧策略，quick tunnel 没有这个开关）。
4. `E=000` ⇒ **tailnet（`CFG.TS_AUTHKEY` + `link=tailscale`）这条路在 DSW 上也是死的**，
   别再把它当保底方案。

**修法一（一分钟，零代码）**：`CFG.hub_url` 直接带端口。

```python
"hub_url": "https://reason-labor-deluxe-electric.trycloudflare.com:2083",
```

**修法二（同一轮落进代码，免得下次还要人手改）**：

* `ALT_HTTPS_PORTS = (2083, 2096, 2053, 2087, 8443)` —— CF 官方支持的备用 HTTPS 端口全集
  （除 443 只有这五个），按实测快慢排；
* `probe_hub` 在**端口级失败**（`blackhole / sni-blocked / tls-blocked / cf-blocked / tls-error`）
  之后，对这五个端口各发**一次真的 HTTPS 预检**（并行，不是裸握手 —— `gateway-5xx` 说明端口通
  但 CF 够不到 hub，那和「被掐」是两件事，换过去只会从超时变成 530）；
* 有任一端口回 `ok`/`http-*` ⇒ 判词改写为 **`port-blocked`**，`facts["alt_port"] = <端口>`；
* `RelayChannel.open` 见到 `alt_port` **当场改写** `hub_url` 再起线程，并打一行
  `→ 本次改走 :2083（https://…:2083）`；改写结果留在 `_args` 里，线程死亡重建时直接用新端口，
  不会再花一次扫描的钱；
* `app-stall`（握手成功、只有 HTTP 不回）**不扫** —— 那时 hub 自己有问题，换端口一样不回。

**真机读数（本机 Windows，`_port_sweep` 直连实测）**

```
_port_sweep(hub_host, ALT_HTTPS_PORTS, …) →
  {2083: 'http-401', 2096: 'http-401', 2053: 'http-401', 2087: 'http-401', 8443: 'http-401'}
with_port('https://a.example.com/x/', 2083) → https://a.example.com:2083/x/
with_port('http://[::1]:8787', 2083)        → http://[::1]:2083      ← 裸 v6 补了方括号
```

（本机这条家宽五个端口全通，所以 8443 也 `401`；DSW 上 8443 被掐正是「按端口掐」的第二个证据。）

**单测**：`test_rollout_relay.py` 25 → **29** 例（+4）——端口回退判词 / `app-stall` 不扫的反证 /
`with_port` 的 v6 方括号 / 通道自己改 `hub_url`。文本断言口径**不抬格**（`"x" not in facts`
被计数成形态断言 ⇒ 改 `set.isdisjoint`，护栏仍 1502）。

**边界**：CF 只在这五个端口上听 HTTPS，别的端口一律连不上（不是「随便换个端口都行」）；
换端口**不影响** relay 的任何契约（注册 URL 仍是 `http://127.0.0.1:<hub 端口>/relay/<node>`，
节点侧不建隧道、不要入站）；中间层若哪天把这五个端口一起掐，就只剩「换域名 / 换承载 / 换机器」。

### §159.5 同一现场 23:00：`ERROR /relay/dsw/v1/result: [WinError 10053]` 不是 hub 的错

端口回退生效后，DSW 节点**真的连上了**（hub 日志里开始出现 `/relay/dsw/v1/result`，
不再是清一色超时）。随之冒出来的第一条「错误」是这个，一分钟 16 条，全被组件错误注册表
按「未处理错误」上报：

```
[22:59:56] [hub-server 127.0.0.1] ERROR /relay/dsw/v1/result: [WinError 10053]
An established connection was aborted by the software in your host machine
```

**它的真实语义：对端先走了。**

* `/relay/<node>/v1/result` 在 hub 侧要**等节点回执**才写响应，`_RELAY_TIMEOUTS` 给到
  **45s**；而调用方（本机 trainer）自己的 urllib 预算更短 ⇒ 它先超时、关连接，
  hub 拿着一条死 socket 去写 ⇒ `10053`（`ConnectionAbortedError`）。同族的
  `10054`（`ConnectionResetError`）与 `BrokenPipeError` 语义一致：**这条连接没了**。
* 所以它是**链路抖动的读数**，不是 hub 的故障。记成 `ERROR` 有两个害处：真错误被淹；
  复盘时分不清「调用方等不及」与「hub 崩了」。
* 上一版为什么连 traceback 都进了注册表：`except Exception` 里先 `ERROR …` 记一笔，
  再 `_json({"error": "internal"}, 500)` —— **写在死 socket 上又抛一次**，那一次的栈才是
  注册表里真正被当成「未处理错误」的那条。对端都没了，回 500 没有任何收件人。

**修法**（`hub/http_face.py`，`do_GET` / `do_POST` 各一处）：

```python
except ConnectionError as e:                       # 10053 / 10054 / EPIPE 一族
    note = self.note_client_gone(path, e)          # 计数 + 节流，返回 "" 表示这条不打
    if note:
        self.log_message("%s", note)
```

* **判据用异常类型，不用文案**（`WinError 10053` 是 Windows 说法，Linux 上是
  `ConnectionResetError`/`EPIPE`）；
* **不回 500、不再抛**：这条分支只落一行
  `WARN /relay/dsw/v1/result: 对端提前断开（累计 N 次，非 hub 错误）：…`；
* **节流**：首条 + 每 `CLIENT_GONE_LOG_EVERY = 10` 条一条 —— 首条当场可见（不用等第
  10 次才知道有这回事），15 连发也不会刷 15 行；
* 计数在 `HubHandler._client_gone`（进程级，与 `_blocked_logged` 同规）。

**单测** `tests/hub/test_hub_client_gone.py`（3 例，连跑 5 次稳定）：

1. 真起 `make_server`，节点线程先 `poll` 拿到 call（**证明 hub 已读完请求体、正阻塞在等回执**），
   主线程再 `SO_LINGER=0` 关连接 ⇒ 立刻发 RST，此时那次写必然炸 —— 断言只有 `WARN`、
   **没有** `ERROR`、stderr 里**没有** `Traceback`，且同一台 hub 下一条 `/ping` 照常 200；
2. 反证：`RuntimeError` 仍走 `ERROR` + 500（别把修复做成「把所有异常都咽掉」）；
3. 节流：12 连发只落 `1 / 10 / 20` 三条。

⚠ `SO_LINGER` 的 `linger` 结构 **Windows 是 `HH`、POSIX 是 `ii`** —— 写错格式在 Windows 上
`setsockopt` 直接失败，测出来的就是「没发 RST、写成功了」，用例会假绿。

**怎么读**：见到 `WARN … 对端提前断开（累计 N 次）` 就说明**调用方等不及先走了**，
要么把调用方预算抬到 ≥ hub 的 `_RELAY_TIMEOUTS`（`/v1/result` = 45s），要么就别当故障查。
见到 `ERROR /relay/…` 才是真问题。

### §159.6 同一现场 23:20：「能连上但不稳」的根因是**探活结构性地在等一次往返**（心跳 + 载荷缓存）

端口回退 + `对端先走` 降噪之后，节点在 DSW 上**连续工作**了，但用户读数仍是「稳定性不佳」，
并给了一个决定性的反证 —— 直连（`--noproxy '*'`）连发三次同一个请求：

```
401 1.260564 / 401 3.523289 / curl: (28) Operation timed out after 6001 ms with 0 out of 25 bytes
```

`401` 说明链路与 hub 鉴权都在回话（不是踩代理、不是被中间层掐），**但延迟从 1.3s 漂到 6s 超时**。
⇒ 「改成直连就更稳」这条假设当场作废：抖动是 `quick tunnel` + 单连接排队久的固有方差，
不在客户端选路。于是这一轮全部精力放到 hub 侧：**把等往返的次数降到零**。

#### 读数（hub 日志 22:40–23:20，非猜测）

| 面 | 读数 | 判读 |
|---|---|---|
| 「未处理错误」1273 行 | **全是 10053/10054**：`/admin/offline` 883 · `/offline/artifact` 197 · `/relay/dsw/v1/ping` **192** · 其余 ~40 | 没有一条是 hub 真崩（§159.5 已把它们从 ERROR 分离） |
| `/relay/dsw/v1/ping` | **186 ok / 192 ×「对端先走」/ 67 × 504** | 探活**一半以上**非 200 |
| `/relay/dsw/v1/task` | 314 ok / 62 ×202（空拍，正常）/ 63 ×504 | 派工也有一档在等 |
| `/relay/dsw/v1/weights` | 16 ok / 2 ×204 / 2 ×504 | 同族 |
| 节点侧自报 | `polls=499 served=438 errors=83`（**16.6% 轮询失败**）、`route=inherit`、预检 `inherit=ok（11010ms）｜direct=TimeoutError` | 出网只有经隧道一条路 |
| 经隧道请求量 | 6968 条，其中 `_poll` **1903**；峰值单分钟 ~85 条、其中 relay 66 | 隧道是稀缺资源，不能靠「祈祷快一点」 |
| 530 突发（23:07:48–23:08:16，失败 40→70） | 与 hub 侧 `task 504` 扎堆（23:07:58–23:08:00 共 19 个）**时间吻合** | 轮询一断 ⇒ hub 侧排队撞 45s |

**两条独立故障**，必须分开修（混成一条就永远修不完）：

1. **`/v1/ping` 在 relay 下结构性不可行**：hub 探活的调用方预算是
   `common.distribution.STATUS_TIMEOUT_SEC = 3s`，而 relay 里一次 `call` 要等节点**下一次长轮询**
   （`POLL_WAIT_DEFAULT = 20s`）才有人取走 ⇒ 两层预算差一个量级，探活约一半时间**注定假失败**
   （节点被记成「这轮够不着」），那个 handler 线程还要空占到 15s 才放手。
   这不是隧道坏，**是设计把一次「本地事实查询」实现成了「一次分布式往返」**。
2. **链路本身抖**（上面三次 curl）：这条只能靠「少用隧道」缓解，不能靠换路解决。

#### 修法：探活改判**本地事实**，载荷按 TTL 顶答

`hub/relay.py`：

```python
CHANNEL_STALE_SEC = 3 * POLL_WAIT_DEFAULT      # 60s：节点每一次 `_poll` 都刷新它
PING_TTL_SEC = 30.0                            # 过这个年龄就后台刷一次（照用不误）
PING_SERVE_MAX_SEC = 120.0                     # 顶到这份上就老实走真调用（不喂化石台账）
```

* `_Box` 加 `last_poll`（**通道心跳的唯一真相**：`poll()` 每轮刷新）、`ping` / `ping_at`
  （最近一次**成功**的 `/v1/ping` 载荷）、`ping_busy`（后台刷新单飞行）；
* 四个方法：`channel_age` / `ping_snapshot` / `note_ping` / `claim_ping_refresh` /
  `release_ping_refresh`（`_Box.__slots__` 同步扩容）。

`hub/http_face.py::_relay_route` 在**回环闸之后、`call` 之前**插一条短路：

```python
if method == "GET" and tail == "v1/ping" and self._serve_relay_ping(node):
    return
```

`_serve_relay_ping` 的三段判据（顺序即优先级）：

| 条件 | 动作 | 为什么 |
|---|---|---|
| `channel_age > CHANNEL_STALE_SEC` | **503** + `relay 通道心跳过期（Ns 未轮询）` | 节点不再轮询 = 通道真断了。**快速失败**，别让调用方等 15s 才拿到同一个结论 |
| 有载荷且 `age ≤ PING_SERVE_MAX_SEC` | 200 + 载荷 + `relayAgeSec`；`age > PING_TTL_SEC` 时**顺带**起一个后台刷新 | 稳态下 ping **零往返**；过期载荷先答，下一拍就新 |
| 无载荷 / 载荷比 `PING_SERVE_MAX_SEC` 还旧 | 返回 `False`，照旧走真调用 | 不拿化石台账去喂 `codeHash` 门 |

配套两处细节（都踩过）：

* **回落路径也必须把载荷存下来**（`_relay_route` 里 `tail == "v1/ping" and status == 200` ⇒
  `_cache_relay_ping`）：否则缓存永远空 ⇒ 每次都走真调用，短路白写。
* **单飞行标记的放回是认领者的义务**（`_refresh_relay_ping` 用 `finally` 放）：
  让 `note_ping` 顺手放回会让两条路互相打开对方的重入权 ⇒ 同一节点两个刷新线程抢同一条更差的链路。

#### 数值为什么是这个数（两头夹，别随手改）

* `PING_TTL_SEC` **下界** ≥ 刷新本身耗时（后台刷新走一次 relay 往返，得等 ≤20s 的长轮询）；
  比它短就变成「刚刷完立刻又该刷」= 每拍一次调用。
* `PING_TTL_SEC` **上界** = 这份载荷的「事实」能滞后多久。它**不是**普通健康快照：
  `codeHash`（派发门，a98 事故就是两个代码版本混跑）与 `bootId`（单实例门）都在体里
  ⇒ **30s 的滞后是可接受的代价，120s 不是**。
* `PING_SERVE_MAX_SEC = 120s` 只覆盖「隧道黑洞」那一档（今夜实测 30s+、curl 撞 6s 超时）；
  再久宁可诚实报「这轮够不着」。
* ⚠ **已知代价（写在这儿免得下一个人当 bug）**：relay 模式下的 `codeHash` / `bootId` 判据最多滞后
  `PING_SERVE_MAX_SEC`。若出现「节点刚重启、本轮却被判 bootId 不一致」，先看
  `worker/node_identity.py` 的钉是否钉在了一条旧载荷上 —— `relayAgeSec` 就是给这条排查留的读数。

#### 单测 `tests/hub/test_relay_ping_cache.py`（6 例，真起 `make_server`）

1. 心跳新鲜 + 有载荷 ⇒ 200，且 `NODE_RELAY.call` 被换成「一调就炸」的桩 —— **证明零往返**；
2. 心跳过期 ⇒ 503 **且不调 `call`**，墙钟 < 3s（`timing-ok: 上界兜底`）；
3. 载荷过期 ⇒ **先答旧值**、后台刷一次；刷新挂在链路上时再来 3 条请求只顶答（`len(seen) == 1`），
   落地后载荷变新值；刷新用的 `timeout` 断言 > 20s（它不挡任何人，给足一个长轮询周期）；
4. 无载荷 ⇒ 走真调用，**并把这次载荷存下**（第二条起零往返、多出 `relayAgeSec`）；
5. 载荷比 `PING_SERVE_MAX_SEC` 还旧 ⇒ 不用化石（走真调用）；
6. 单飞行开关：第二次 `claim` 为 `False`、`note_ping` **不**代放、`release` 才放回。

#### 怎么读

* 见到 `503 {"error": "relay 通道心跳过期（Ns 未轮询）"}` ⇒ **节点不在轮询**（进程死了 / 出网断了），
  而不是「ping 端点坏了」；`Ns` 就是最后一条长轮询距今。
* 见到 200 且体里 `relayAgeSec` 很大 ⇒ 这条是缓存顶答的（隧道可能正在抖），不是节点坏。
* 探活**不再**是「这轮够不着」的主要来源；再出现 `/v1/ping` 504 只可能落在「载荷比 120s 还旧
  且真调用又超时」那一档 —— 那说明链路已经断了至少两分钟。



## §158 采样节点的「只出网」接入：hub 会合 relay（2026-11-18）

**现场（ModelScope / 阿里云 8C32G，`rollout.ipynb`）**：连续多个会话死在同一个点。

```
[09:17:29] 环境=local 通道=cloudflared workers=8 … hub=已配置
[09:18:07] 预检: api.trycloudflare.com:443 inherit=fail direct=fail ｜ 边缘7844 tcp=fail
[09:18:08] （复用持久缓存 cloudflared，跳过下载）
[09:18:24] cloudflared 第 1/3 次未就绪（进程已退出 rc=1，存活 17s）
[09:18:24]   | {"level":"info", … "Requesting new quick Tunnel on trycloudflare.com..."}
[09:18:45] 第 2/3 次… 16s   [09:19:11] 第 3/3 次… 16s
```

**同机实测（把「没网」「DNS」「端口」三类分开）**：`hub 443 tcp ok 417ms` / `api.trycloudflare.com 443 tcp ok 175ms` /
`github.com 443 ok 119ms` / `registry.npmmirror.com ok 20ms`，但 `hub /ping` 与 `api.trycloudflare.com` 的 **HTTPS 全失败**
（`hub` 在本地实测对 `/ping` 回 **401**，说明 TLS+HTTP 链路本身是好的 —— 节点那边拿到的是连接/TLS 级失败）。
⇒ **这台机器建不出 quick tunnel**：建隧道那次 443 与边缘 7844 都不通，而 hub 自己的 `*.trycloudflare.com` 是通的。

**为什么调参数没用**：7844 是 Cloudflare 写死的唯一边缘端口（官方：TCP+UDP 7844 都被封时 *“the tunnel cannot
function”*），cloudflared 的**边缘拨号不读** `HTTP(S)_PROXY`（PR #1514 至今未合入；`CFG.net_proxy` 只影响建隧道那次 API 调用）；
quick tunnel 还会在边缘注册完成前就把 URL 打进日志 ⇒ 「URL 有了但 hub ping 422」是另一个已知形态，与本次（连名字都没拿到）不同。
三次阶梯（http2/direct/auto）在 16–17s 处一模一样地 rc=1，就是这条结论的直接证据。

**落地：`link=relay`（反向会合）**

| 面 | 形状 |
|---|---|
| 节点 | `remote/rollout_relay.py::RelayLink`：6 个长轮询线程 `GET {hub}/relay/<id>/_poll?wait=20` → 打本机 `127.0.0.1:<agent_port>` → `POST …/_reply/<rid>`；`local_port` 由应答告知。生命周期归 `RelayChannel`（起/等端口/失败清理/`supervise()` 重建），`rollout_node` 只持有它 |
| hub | `hub/relay.py::NodeRelay`（待办队列 + 在飞回执 + 统计，纯 stdlib）· `hub/http_face.py::_relay_route` 三条路由 |
| 注册 | `url = http://127.0.0.1:<hub 端口>/relay/<node>` —— trainer 与 hub 同机，所以 `common.distribution` / trainer / eval / dashboard **零改动**（它们只是在 `url` 后面拼 `/v1/...`） |
| 回落 | `CFG.link=auto`：tailscale → cloudflared → **relay**；`link=relay` 可强压；`link=cloudflared` 不回落（明确意图不被改写） |
| 监护 | relay 线程全停 ⇒ 判死 → 重建 + 重注册（与隧道判死同一处归一，没有第二份状态） |

**三条硬边界（都对应一种真机故障形态）**：

1. **只收回环调用**：调用侧要求 `peer` 回环且 `attributed_source` 的 `via == "peer"` —— cloudflared 回源的对端也是 127.0.0.1，
   只看 peer 会把公网流量放进来（任何人知道 node id 就能借 hub 打本机）。节点侧 `_poll`/`_reply` 用 `HUB_TOKEN`。
2. **迟到回执按 rid 丢弃**：调用方超时后那一条已从 `calls` 摘掉（`reply` 返回 False + `late` +1），绝不把上一条的答案
   串给下一条 —— 隧道时代靠 410/幂等键兜的那类事故，这里靠 rid 唯一。
3. **等待全有界**：调用方 timeout（15 / 45 / 150s 按路径）· poll wait ≤60s · 待办上限 32（满了丢最老）· 回执 TTL 180s。
   节点掉线时训练侧拿到的是「超时」（与 530 同类，可重试），不是一个永远挂住的 handler 线程。

**代价**：每请求多一跳节点↔hub RTT（国内 200–400ms）；带宽不增加（权重本来就是经 hub 家宽出、节点回包）。
**边界**：relay 只服务于「trainer 与 hub 同机」这一既有部署形态；`nodes[].url` 在控制台会显示成回环 relay 地址。

**验收**：`tests/hub/test_relay.py` 9 例（往返含请求体逐字节 / 空拍 / 超时后迟到回执丢弃 / 回环与 CF 归因 403 / Content-Type 选择）·
`tests/remote/test_rollout_relay.py` 6 例（hub→agent→hub 全链路 + `local_port` 与注册 URL + agent 4xx 原样回执 vs 端口不通 502 +
`RelayChannel` 起通道 / 老 hub 不回 `local_port` 时放弃且不留半开通道 / 线程全停后 `supervise` 重建）·
`tests/remote/test_rollout_node.py` 强压表 +2；分层账本登记 `hub/relay` 与 `remote/rollout_relay` 均 L0；
`nn-python-gate.sh` 全绿（ruff + mypy 941 文件 + pytest 6191 passed）· 根项目 `bun run check` 绿（2975 pass）。
**顺带的归属调整**：`remote/rollout_node.py` 已顶在 1000 行 LOC 预算上，把预检/姿态四项（`direct_env`/`probe_https`/`probe_tcp`/`net_probe`）
下沉到 `remote/rollout_tunnel.py`，本模块保留同名 re-export；测试补丁目标改成新所有者（`monkeypatch.setattr("remote.rollout_tunnel.probe_https", …)`），断言一字未改。
**真机复测未做**：需 ModelScope 重跑一次 + hub 重启到带 `/relay/` 的版本（节点代码随 clone 自动更新，hub 不会）。

**被否决**：named tunnel / 域名（用户排除，且仍要走 7844）· 第三方免费隧道（把 1/3 算力押在一个免费服务与它的域名可达性上，
还新增运行时依赖）· hub 上开 CONNECT 代理给 cloudflared（家宽上行与公网暴露面更差，且**建隧道那一步 443 仍不通**）·
把 rollout/eval 派发改成原生 pull（动「谁发起」语义与 agent 任务参数面，是主链路手术）。

决策 → `DECISIONS.md §2026-11-18-goalnn-rollout-relay-rendezvous`。

## §157 P2 gate 判据改「实测噪声底 ∪ 2 ulp」，判 PASS（2026-11-17）

**背景**：P2（`corpus_fmt=replay` 与 `full` 在相同起点/采样/seed 下 PPO 结果一致）的判据原是
「逐位相同、无容差」，依据是 s1 里 `fe` vs `fe2` 两轮 44/44 张量 bit-identical。A2（§155）之后
s2 复跑仍非逐位 ⇒ 先判 FAIL；s3 随即证明噪声底不是 0。

**根因**：`src/nn/conv/conv_native_adapter.ts:347` 的 `ATTEST_TOLERANCE = 1e-5` 是**相对容差**
（注释自承比观测值宽 ~20×），rollout 每局在 native（FMA，一次舍入）与 wasm（两次舍入）之间
**动态选**，差 1 ulp 也被放行 ⇒ 同配置两次独立采集**构造上就不逐位相同**。「逐位无容差」在
混合后端下不可达，不是被测对象有问题。**这也是「同 seed 重跑必须逐字节」这类断言在整仓的
通用前提**：凡涉及 NN 前向的读数，容差必须从实测噪声底起算。

**判据 C**（可复算）：`容差(项) = max(实测噪声底(项), 2×ulp32(|x|))`，逐项判 `|Δ| ≤ 容差`；
判决里分开报告「≤ 实测底」与「靠预算兜住」两种。噪声底取**两对**独立重跑逐项 max
（`fe-s2↔fe-s3`、`re-s2↔re-s3`），先过有效性闸：四臂 it1 的 `shards=30` / `data_fp=75f03448f325`
全同 ⇒ 噪声对与 A/B 对是同一批局。

| 噪声对 | kl | policy | value | entropy | mean_ret | 张量最大 |
|---|---|---|---|---|---|---|
| `fe-s2↔fe-s3` | 3.517e-11 | 4.366e-11 | 6.209e-10 | **0** | 7.761e-11 | 2.384e-07 |
| `re-s2↔re-s3` | 2.728e-11 | 5.772e-10 | 1.242e-09 | 3.104e-10 | 3.881e-11 | 3.576e-07 |

**判决 = PASS**：44 张量 41 个逐位相同，余 3 个各差 1–2 个元素、每个正好 1 ulp；`value`/`entropy`
逐位；`policy` 1.649e-10 ≤ 底；`kl` 4.123e-11（0.2 ulp，超底 1.17×，靠预算兜住）；`mean_ret`
相邻量化档。**且**钉死后端（`NN_NATIVE=0`）后零容差直比，两路 `obs`/`scalars`/`extra` 三张
**sha256 逐字节相同** ⇒ 残余 2.38e-07 全部来自后端选择，与 `corpus_fmt` 无关。

**不做**：不为「逐位」钉后端（`NN_NATIVE=0` 慢 3.5×，直接吃采样吞吐）。真要清理走
`-ffp-contract=off` 重编（`reports/build-repro-20261117.md` §8 方案 B），与下一次 `src/nn/**`
正常改动合并在一个重启窗口里做。

**顺带纠正的两条旧说法**：①「entropy 天然免疫（被 f16 抹平）」——`re` 对抖 3.104e-10，那是运气；
②「`lp_*` 都是 f16」——实际 `RL_F16_FIELDS = ("lp_move","lp_fire")`，`lp_hold`/`reward`/`value` 是 f32。

全文 → `reports/p2-verdict-c-20261117.md`；决策 → `DECISIONS.md §2026-11-17-goalnn-replay-p2-verdict-c`。
复算：`nn-training/.venv/Scripts/python.exe tmp/cmp-verify-s2.py`，机读输出 `tmp/replay-verify/s2-verdict-c.txt|.md`。

## §156 P3 落地：PPO 语料装载器缺省切 lazy（2026-11-17）

**背景**：P3（`plan/replay-corpus.plan.md` D6/§5）的两半已在 2026-11-16 落过 —— lazy 装载器
（`worker/ppo/lazy_corpus.py`）与等价测试；缺的只有「测试绿之后把缺省切过来」这一步（当时的
否决理由：未做真机 35×20 墙钟/VRAM 验证）。

**改了什么**（三处缺省，同值 lazy）：

* `worker/cli.py --ppo-loader` → `_d("ppo_loader", "lazy")`（生产真源 = rl-config `rl.ppo_loader`；
  本机 rl-config 未写该键 ⇒ 立刻生效）；
* `worker/ppo/engine.py` 独立 CLI 缺省 lazy；
* `biz/course_spec.py::CourseConfig.ppo_loader` 文档缺省 lazy（该字段是「显式才覆盖」）。

**协议缺省不动**：`common/manifest.py` 仍 `"eager"`、`remote/train_core.py` 仍
`manifest.get(..., "eager")` —— 发布端只在 `ppo_loader != "eager"` 时写键 ⇒ 旧 manifest 逐字节跑
旧路径，lazy 永远显式声明。回滚 = `--ppo-loader eager` / `rl.ppo_loader: "eager"`（课程里的显式值
照旧优先）。Paddle 后端仍**响亮拒收** lazy（`remote/paddle_env.check_ppo_loader`）——实验臂必须
显式写 eager，不静默退回。**（2026-11-18 作废：Paddle 双生已接 lazy，见 §162。）**

**同机 A/B**（新台架 `tools/perf/ppo-loader-bench.py`；合成语料 40 shard × 502 = 20,080 样本 /
obs 220 MB / mb=1024，win32 2 vCPU 本机）：

| 段 | eager | lazy | 读法 |
|---|---:|---:|---|
| scan+GAE 装载 | 2.14 s | **0.20 s** | lazy 不 concatenate 全量，只 GAE + 常驻小字段 |
| 随机 gather（8×1024 行 = 90 MB obs） | — | 0.09 s ⇒ **1,002 MB/s** | 与云机实测 1,749 MB/s 同量级 |
| 每 mb 转 torch 张量（CPU） | — | 6 ms / 8 批 | GPU 的 H2D 只能在目标云机量 |
| 逻辑等价 | — | — | `gather(rows)` 与 eager `concatenate()[rows]` **逐字节相同** |

**未在此机验证**（照旧记账，不假装有）：35×20 真语料的 GPU H2D / update 墙钟与显存余量 —— 那是
plan §6.6 五档 verify 的事（`verify-fl`/`verify-rl` 就是装载器对照臂）；本机无 GPU，RSS 探针也缺
psutil ⇒ 不编数字。

**为什么可以先切**：lazy 的峰值 = 常驻小字段 + mb 行（491k 样本 ≈ 1.0 GiB，测试锚），与语料总量
无关；装载段实测快一个量级；等价测试 10 例（chunk 逐字节 + 最终权重逐字节，含新增的「缺省必须是
lazy」钉子）绿。风险面只剩「目标卡上的 H2D/update 吞吐」，而它在 `verify-fl` vs `verify-fe` 的
A/B 里立刻可见，回滚一个 flag。

## §155 `corpus_fmt` 缺省翻成 replay + A2（取消 f16 单边偏置）（2026-11-17）

**拍板**：用户令「A2，把 replay 设为默认！」。§154 已把 replay 定为常态，本节补两件落地的事：
**缺省值**与**两臂等价性**（f16 那一处曾经不等价）。

### 为什么 replay 可以当默认（三个硬约束都已就位）

| 约束 | 状态 |
|---|---|
| payload 4.7× 小（4.50 → 0.96 MB）、下载 2.81 s → 0.71 s | 五臂真机实测 |
| 转换腿有确定兜底（bun 优先、node 兜底），`convert_fallback` 进账 | `serve_pool spawned=4 killed=0 fallback=0` |
| 旧 worker / 旧 agent 收 replay 单 | **fail-closed**：`replayCorpusSupport` / `CAP_REPLAY_CORPUS` 双能力位 + `payload 缺 obs ⇒ 0 shard ⇒ SystemExit`，不静默训 0 样本 |

### A2：`scalars`/`extra` 移出 `RL_F16_FIELDS`（唯一已证的分叉根因）

五臂实测的机制：`payload_slim._member` 里 `REPLAY_DROP_FILES` 排在 f16 **之前**，而这两张同时
出现在 f16 表与 DROP 表里 ⇒ **full 臂训练在 f16 语料上、replay 臂在 f32 上**（转换器以 `'f4'`
重造）。it1 语料同源（samples 65026 逐字相同）却 it2 就分叉：终态权重 max|Δ| 9.5e-3、
changed 18940/73668。

- 收窄后 `RL_F16_FIELDS = ("lp_move", "lp_fire")`（`lp_*` 两臂都不过 DROP ⇒ f16 对称）。
- 护栏：`test_f16_set_never_intersects_replay_drop_set` —— **两表必须不相交**。判据不是"误差
  多大"，是"两臂是否被同等对待"；逐字段查精度抓不到这条（它只比对同一份表示的舍入）。
- 代价（xz 后实测）：payload **+474 KB / +10.5%**（4.50 → 4.98 MB）、下载 +0.3 s。
- **迁移口径**：2026-11-17 之前产的 full 语料是 f16 版 `scalars/extra`，之后是 f32 ⇒ 历史权重链
  的"语料精度"一次性断代；跨线的 `changed` 是**下界**（i16 权重容器吃掉微差）。

### 默认**不是**全局：同机腿在轮边界被降级（`_resolve_corpus_fmt`）

判据 = 「rollout 与 PPO 是否同一台机器」：

| 轮形态 | rollout 在 | PPO 在 | 结果 |
|---|---|---|---|
| `rollout_src=local`（默认） | 本机 / 采样节点 | hub 上的 worker | replay ✓ |
| `rollout_src=node`（kind=iter） | 节点 | **同一台节点** | 强制 full + 一行日志 |
| `--export-bundle`（kind=run） | 节点 | **同一台节点** | 强制 full + 一行日志 |

改的是 `args.corpus_fmt`（下游四处同源：`build_rollout_cmd` 的 argv / dispatch 的 `corpusFmt` /
`begin_payload_parts` 的段身份 / `publish_job` 的 manifest）—— 任一处单独判都会让段身份与
manifest 打架（`take()` 失配 → 零落盘轮 `SystemExit`）。原始请求另存 `args._corpus_fmt_req`
（函数每轮可重入，必须从请求而非上一轮结果起算）。

回滚：`--corpus-fmt full`。⚠ `nn-training/rl-config.json` 是 gitignored 的（含 token），
所以**代码里的 argparse 缺省才是真源**，该文件的 `rl.corpus_fmt` 只是本机覆盖。

## §154 replay 语料全链路 profile：录制侧与转换侧的热点、两条已落地的提速（2026-11-17）

**背景**：用户定为常态 —— 所有课程训练的 rollout 都走「导出 replay → worker 转换 npy」。这份记录
回答「这条链路还剩多少可掩的墙钟」。样本 = stage 3 / hard / seed 2000000001 / **6771 tick /
678 决策**（一局 1.46–1.64 s）。方法：`bun --cpu-prof-md` **只用来排序**（它采样很疏：1.55 s 的局
只出 315 个样本），所有数字用直接计时对账。

### 归因（一局）

| 段 | 成本 | 占比 | 说明 |
|---|---:|---:|---|
| NN 前向（native conv） | 1.77 s / 2.34 s profile | 74% | rollout 的真大头，与语料格式无关 |
| sim tick | ~110 ms | 5% | 采样腿 |
| ObsEncoder | ~33 ms | 1.5% | 每决策一次 |
| replay 录制（`recordFrame` 自计时） | 17.1 → **11.5 ms** | 0.8% | 见下 ② |
| 每决策 obs 拷贝 + 哈希 | 8.2 → **1.1 ms**（+局末一次 3.8 ms 等价） | 0.4% | 见下 ① |
| 分片落盘（标签 + replay + manifest） | ~15 ms | 1% | 两种格式共有 |

转换腿（`tools/sim/replay-to-shard.ts`，一局一进程）：**convertMs 174–216 ms**（含写 7.9 MB obs）
= sim ~105 ms（47%）· encode ~33 ms（15%）· 写盘 ~16 ms（7%）· 分配/解析 ~25 ms（12%）·
obsHash ~4 ms（2%）· import ~9 ms ⇒ **26–32 µs/tick**。plan §1.4 的池化实测（2.2 µs/tick、
7 worker）是另一台机器的口径，**这里不存在倍数级余量**：转换器是确定性重放，sim 不能跳、
obs/scalars/extra 必须逐字节重算。

### 已落地（identity 逐字节不变）

① **replay 不再逐决策 `encoder.obs.slice()` + 逐次 `hasher.update`**：决策 obs 直写进一块
**64 样本固定块** `obsFlat`（`.set` 11.5 KB/决策，块满即喂哈希器、尾块在局末补喂）。实测
678 决策：slice 4.2 ms + 678 次 update 4.0 ms → 678 次 `.set` 1.1 ms（整块一次 update
3.8 ms，11 次分块 update 同量级）。`obsHash` 仍是 `sha256(concat(obs_i))`（D4 规格未动），
新旧值逐字符相同。full 不分配该缓冲；固定块而非整局一块是**内存纪律**：`max_ticks=36k` 时
整局缓冲 = 41 MB/局，手机上 × 6 并发就顶到 GB 级，分块后恒为 ~735 KB。

② **`InputRecorder` 只在 coop/spectateDual 局写 frames2 的空闲填充**：旧代码每 tick 无脑 push
一个 `{direction:null,…}`（单机局 6771 个/局，`finalize` 直接丢掉）。`recordFrame` 自计时
17.1 → 11.5 ms/局。

③ 合起来：`replay` 相对 `full` 的单局墙钟差从 **+110–120 ms（+6%）降到噪声内**
（best-of-4：replay 1461 ms / full 1468 ms；改前 replay 1923 vs full 1805）。
对账：`obsHash`/`framesBase64`/`tickHashes`/`finalState`/`initialSnapshot` 全部逐字符相同；
full 模式 14/14 分片文件 sha 不变；`bun run check` 绿。

④ **`codeSha` 不再每进程遍历整棵树**（2026-11-17，用户指令「消掉 codeHash 开销」）：
`worker/cmd.py::local_code_sha()`（进程内记忆，≈0.03 s/次）算好 codeHash，`build_rollout_cmd`
在 **`--corpus-fmt replay` 同一条分支**追加 `--code-sha <64hex>`；导出器拿到就直接用
（`replayCodeShaOverride`），零遍历。三个口径点：

* **只在本机腿透传**：远端跑的树是 job 里解出来的 `ts_code.zip`，拿 hub 的 hash 当它的身份就是
  撒谎；而 `node_side` 一律 full（没有 `replay_meta`）——两条纪律正好落同一条分支。
* **自算路径也变快**：`collectCodeHashEntries` 去掉 ~200 次冗余 `stat`/`existsSync`（目录判定改
  `withFileTypes` 的 dirent，缺失/非普通文件只在读失败后用一次 stat 兜底区分）⇒ 15.3 → 13.5 ms，
  `codeHash` **值逐字符不变**（旧/新实现同进程对拍 `hashSame=true`、`codeHashReport()` 全等）。
* **收益的诚实口径**：池化腿本来每个 worker 只付一次（`make_local_pool` / dispatcher 每个权重
  版本一个池）⇒ 真实节省 = `workers×13.5 ms → 0`（8 worker ≈ 108 ms/轮，≈0.01% 的 808 s 轮）。
  它真正消灭的是**逐局 spawn 腿**（`NN_SERVE_POOL=0` 回退 / 直跑 CLI / 云机单局）那 ~1.7%/局的
  固定开销。别指望它在训练墙钟上看得出来——这条的目的是「身份字段不该带 I/O」。

⑤ **metrics.npy 改列主序**（payload 瘦身 B，2026-11-17，用户指令「评估并落地 metrics 传输瘦身」）：
`metrics` 是 **90 列计数器**（87/90 列逐值整型），行主序把「同一列的相邻行」隔了 360 B ⇒
仅能拿 13× 压缩。改成**列主序**（`npyBytes(..., 'F')` → 头里 `'fortran_order': True`）后
**逻辑数组完全不变**（`np.load` 直接还原，shape/dtype 不变），而 deflate 看到的是连续同列：

| 量 | 行主序 | 列主序 | 变化 |
|---|---:|---:|---:|
| `metrics.npy` 盘上字节 | 244,568 | 244,568 | 0（只是重排） |
| `metrics.npy` gz6 | 19,032 | **14,401** | **−24.3%** |
| replay shard 的 BCV2 容器（真传输形态） | 32,388 | **27,880** | **−13.9%** |

对账（同一局 stage 3 / seed 2000000001 / 678 样本）：`np.array_equal(旧, 新) == True`；
转换器 `OK samples=678 ticks=6771 obsHash=sha256:7e6b4b06…`（与改前逐字符相同）；
`obs.npy` 与 full 路径逐字节相同。全部 metrics 消费者走的都是 `np.load`
（`npyio.read_npy` / `np_core.load_shard_fields` / 分析脚本），**无一手工字节读**；
TS 侧只解析头（`npyRowCount`），不读数据 ⇒ 读侧零改动。

### 测过但明确不值得动

- `src/config/stages.ts::decodeLevel`（模块加载期 35 关）：**1.9 ms/进程**（profile 里 14% 是采样
  假象）。池化后每 worker 一次，忽略。
- `computeCodeHash()`（`replay_meta.codeSha`）：初测 **15–17 ms/进程**（180 个文件 / 2.67 MB，
  sha256 本身 ≈0 ms——成本全在 180 次 open+read 的 syscall）。用户点名后两刀已落地（见下文 ④）：
  本机腿**归零**（launcher 透传 `--code-sha`），自算路径 13.5 ms。
- 转换器 7.8 MB `Uint8Array` 分配：**0.76 ms**（profile 的 `Float32Array` 7.7% 同样是假象）。
- 转换器每决策 3 次 `subarray()`、`npyRowCount` 整文件读、`.tmp`+rename：均在噪声内。

### 结论

replay 形态的新增成本只有两处：**录制 ~12 ms/局（0.8%）+ 转换 26–32 µs/tick**（云机池化 =
43 s / 491k 样本轮，≈ PPO 808 s 的 5%）。继续压墙钟请去 ① PPO 侧（plan P3 的 lazy loader）
② 采样侧 NN 前向 —— **别在 replay 编解码上找倍数**。

⚠ **「metrics 241 KB/局 ≈ 8.4 MB/轮，是 replay 的 13 倍」是记账口径错误**（2026-11-17 复测）：
241 KB 是 `metrics.npy` 的**盘上**字节，而它 gzip 本身就是 13× —— 两个数并不独立。真传输形态是
BCV2 容器（**整包** gzip6）：实测一局 replay shard 容器 **32.4 KB**（其中 metrics 19.0 KB = 59%、
`replay.json` 2.9 KB、`value`+`lp_*` 8.3 KB、其余 1.3 KB），35 局一轮 ≈ **1.1 MB**，列主序后 ≈ **0.98 MB**
—— 不是 8.4 MB。metrics 确实是 replay 容器里的**头号成员**（这是真的），但它的绝对值已经小到
`<1 s/轮` 的隧道时间量级。

## §153 节点池的读数与真凶：`NO_PROXY` 里的 LAN 网段 + 分桶/drop 原因（2026-11-14）

**背景**：用户问「rollout 节点与 trainer 的长连接要不要改成一节点一多路复用 + 跨 it 保持」。原
`plan/task-stream-chunked-keepalive.plan.md` 先把矛头指向「同步 `/v1/task` 是 close-delimited
⇒ 每局重建 TCP/TLS」，并给出「connect=79 ≈ 65 局」的现场表。评审用本地探针 + 线上节点把它逐条
推翻（全文见 plan §1）：

1. **Bun 1.4.4 本来就发 chunked**。只给 `Content-Type` 的流式 `Response`：`curl -D -` 直接看到
   `Transfer-Encoding: chunked`；Python `r.chunked=True / will_close=False / len=None`；显式再设
   该头，响应逐字节无差别 ⇒ 「加 header」是空操作。用真 `common.http_pool.request` 打逐字节
   复刻的 sync task 形状（空格心跳 + 末尾 payload）三连发 = `reuse=2 connect=1 drop=0`。
2. **每请求重连的是 LAN 三台**（a96/a97/a98）。同一个 `/v1/status`：经 `127.0.0.1:7890`
   → `Connection: close`（`will_close=True`，3 发 0.282s）；直连 `192.168.0.97:8443` → 无该头
   （3 发 0.109s）。根因：`urllib.request.proxy_bypass()` 在 Windows 读注册表、**不读 env**，而
   本机 `NO_PROXY=…,192.168.0.0/16` 本来就把 LAN 交给直连。
3. **计数本身不可归因**。`http_pool._STATS` 是进程级、`take_stats()` 读后清零；同一个 serve
   进程并发跑 10+ 课程（`y26-clear` 2576 行 / `g4-special` 2417 / `o2-gq` 1922 / `z2-*` …）
   ⇒ 每行 `round done` 都在抢桶。`ok=n` 是结算局数不是请求数；`connect` 还含 ping/status/
   weights/rescan/竞速副本/收工中断。§152 的「新建 0.77s vs 复用 0.32s」仍是有效读数，但
   「谁在重连」当时读不出来。
4. **tunnel 那一跳是好的**：dsw `/v1/status` 两连发 `Connection: keep-alive`、`num_connects=0`。
5. **收工/竞速也在制造 drop**：`abort_scope` 关掉在飞响应 → `read()` 抛错 → `_drop_conn` +
   `URLError`（`OSError` ⇒ `is_transient_error` ⇒ 重排）。与 framing 无关。

**改了什么**：

1. `common/http_pool.py`：计数改成**按桶** `_STATS[bucket][key]`（bucket = `<course>/<kind>`，由
   `distribution.pool_bucket()` 拼）；`drop` 拆原因 `will_close|error|abort|redirect|idle`；
   `connect_ms` 只在 miss 分支计时；`stats_suffix(bucket)` 行内标签取 kind 段；
   `NODE_HTTP_POOL_IDLE_SEC`（默认 **0 = 不老化**）超龄主动重连。
2. `common/net_http.py`：`env_no_proxy()`（`*` / 精确 / `.suffix` / IPv4 CIDR）+ `bypass_proxy()`
   = 回环 ∪ `NO_PROXY`；`urlopen` / `racing_urlopen` / `http_pool.proxy_for` 三处同一判据
   （`NODE_HTTP_POOL=0` 的回退腿也绕开 LAN 代理）。
3. `common/distribution.py`：`set_request_tag(tag, kind=…)` / `set_request_kind()` / `request_kind()`
   + `_kind_from_url()`（`/v1/task|result` 按 `mode=eval` 分 rollout/eval）+ `pool_round_suffix()`。
4. `trainer/dispatch.py` 的 `[dist] round done` 行尾同时打 `pool[rollout]` 与 `pool[eval]`；
   `worker/eval_exec.py` / `trainer/batch_runner.py` 用 `set_request_tag(..., kind="eval"|"batch")`
   覆盖用途段。

**现场复验（2026-11-14，同一台机）**：a96/a97/a98 三连发 `/v1/status` = `connect=1 reuse=2
 drop=0`（修前每次 `drop_will_close`）；self 同口径也是 `connect=1 reuse=2`。

**已知 latent（本次未修，先记账）**：https 目标经代理时，池路径建的是 `HTTPConnection` + 
`set_tunnel`（**缺 TLS 包装**）⇒ 代理回「400 The plain HTTP request was sent to HTTPS port」。
生产没触发是因为控制台 `shapeLoopbackNoProxy()` 把 `.trycloudflare.com` 写进 `NO_PROXY`（走直连）；
一旦有人靠环境代理访问 tunnel 且没写 `NO_PROXY`，池路径就会整条腿失败。修法：https 目标用
`racing_connection("https", proxy_host, proxy_port)` + `set_tunnel`（urllib 的 HTTPSHandler 就是这么做的），
需要一条能跑的 CONNECT 代理 stub 才够测。

**验收**：`tests/common/test_http_pool.py`（分桶隔离 / 四种 drop 原因 / idle 老化 / connect_ms）·
`tests/common/test_net_http_env_no_proxy.py`（`*`、精确、`.suffix`、CIDR、回环回归）·
`nn-python-gate` 6054 passed。

## §152 派工槽位不再取小 + 节点 workers ×2 + 长连接池 + 磁盘阈值可配（2026-11-14）

**现场**（gcs，2 物理核，2026-11-14 00:29）：`/v1/status` `cpus=2 workers=2 persistReady=2`，
30 分钟 599 局（rollout 219 / eval 380）＝ 20 局/分；节点侧 `svc 2.16s / wall 9.33s` ⇒
槽位占用 **36%**（20×2.16 ÷ (2×60)）。派发日志却是 `concurrency=2`，而 `rl-config.gcs.concurrency=4`
—— `node_slots = min(config, ping.cpus)` 把操作者的旋钮吃掉了一半。传输侧：新建连接 **0.77s**（中位）
/ 复用 **0.32s**，单局结果包只有 163KB（≈0.43Mbps）⇒ 瓶颈不是带宽。

**改了什么**（全文 / DoD / 风险 → `plan/node-throughput-and-keepalive.plan.md`）：

1. `node_slots(configured, cpus, workers)` = 显式 config 优先，缺省 `ping.workers → cpus`；
   `/v1/ping` 增报 `workers`；rollout / eval / rescan / batch 四处共用（eval 的 `eval_slot_cap`
   让位逻辑保留）。**这取代 §148 决定 C 的「并发取小」**：派工线程每局被隧道往返与结果回传整段
   占住，按核数取小让节点 64% 时间空转；超额认购的防线改由 agent 准入队列（有界排队/503）承担。
2. 节点 `CFG.workers=0` 的 auto 从「物理核」改为「**物理核 ×2**」，并打 `workers 自检: … ping=…ms`；
   `★ workers 超额认购` 用「ping ≥1.5×基准且 ≥1s」判（§148 事故里 1.8s→30~60s 就是这条信号）。
3. 派工顺序按 50 局 `wallSec` 窗口均值升序启动（`policy.nodeOrderBySpeed`），**只排序不减槽**；
   数据源 = 每轮现读 `dist-agent-meta.jsonl` 尾部（结算时追加 `wallMs`），不驻留内存、不新增落盘文件。
   生效面有限：worker 从同一个
   `pending` 队列抢活，排序只影响开轮第一波；`need` 节点在权重 POST 回调里孵化，那部分尽力而为。
4. `common/http_pool.py`：thread-local keep-alive（键 = scheme/host/port/proxy），复用
   `net_http.racing_connection`（§149 的竞速 connect 不复制第二份）；**每请求刷新 socket timeout**
   （任务 900s / ping 3s 共用池）；重发**白名单**：仅「传输异常 ∧ 未拿到响应头 ∧ 不收工」重试 1 次，
   `/v1/task` 不重发（agent 同步路径不认重名任务，重发 = 再开一局）。`NODE_HTTP_POOL=0` 逐字节回退。
5. `CFG.disk_floor_mb` / `disk_warn_mb`（默认 2048/4096，**默认值不抬高**）+ agent
   `--disk-floor-mb/--disk-warn-mb`；`ping`/`status` 回显**生效值**；10 分钟周期行与档位切换
   `★ 磁盘…` 即时行共用同一次 `/v1/status`（零额外请求）。

**验收**：`tests/common/test_http_pool.py` 8 条 · `tests/trainer/test_node_speed.py` 6 条 ·
`test_node_probe_budgets.py` 7 条 · `tests/remote/test_rollout_node.py`（`_slot_count ×2`、CFG→argv、
`disk_line`、两行摘要）· `tests/agent/disk-level.test.ts` 17 条；`bun run check` 2780 passed、
`bun run build` 过、`tests/{common,trainer,remote}` 全绿。

**回退（三处都不改代码）**：`CFG.workers=物理核数` 重跑 cell · `policy.nodeOrderBySpeed=0` ·
`NODE_HTTP_POOL=0`。

## §151 hub 发布的 job 行带课程名（2026-11-13）

**现场**（用户口径）：共享 hub 把多门课的活派给**同一台**云端 GPU worker，而云机日志每行只有一个
16 位 `job_id` —— 它是幂等键的哈希（`common/job_identity.py`；**故意**不含课名：身份不能跟着展示名
漂，改它会换 job 身份）⇒ 看云端日志分不出正在训练的是哪门课。

**改法**：job 的日志出口包一层前缀 `[course=<course_name>] `（`common/logutil.py::course_tag` +
`tagged`），两条腿各一处：pull（`remote/job_round.py::run_one_round`，从 claim 那一行起）与 push
（`remote/worker_server.py::_execute_job`；另有受理/入队/幂等三行在主线程）。`course_name` 是发布端写进
manifest 的可读短名（`trainer/loop_remote_job.py` / `trainer/bc_loop.py`）；**缺席 = 空串 = 逐字节旧行**
（旧发布端 / 无课程），`tagged(log, "")` 连函数身份都不换。

**hub 侧同规**（同日第二批）：`remote/push_dispatch.py` 的派发/回传日志也带同一前缀 —— `_run_one` 一
开头建 `jlog = tagged(self._log, course_tag(course))`，再沿 `_await_result` / `_requeue` /
`_cancel_others` / `_warn_slow_upload` / `_warn_slow_result` / `accept_result` 传下去；课名取 **hub 的
课程键**（派发器就是按它轮转、与 `/admin/queue` 同字），不是 manifest 的 `course_name`。`_await_result`
自己也有 `course`，所以缺省自建（直接调它的腿不会因忘传 `jlog` 退回旧形状）。`_note_starved` 原本写在
括号里的课名改成同一前缀（一份日志两种写法会让「按课名捞」漏行）。

**边界**：预取腿（`pf_store.start_fill` / `_prefetch_fill`）拿**未包装**的 log —— 它下的是**下一份**活
（可能是另一门课），套上本 job 的课名就是谎报归属（那些行本来就自带 `prefetch <jid8>`）。
判据 = `tests/remote/test_job_log_course.py`（worker 两条腿**全行**带前缀 / 无 `course_name` 时零变化 /
hub 派发与 410 回传行带前缀）。

**生效面**：云机跑的是代码快照 ⇒ 要发布新快照（控制台「重打快照」）并重启 worker / notebook 重跑
push cell 之后，日志才有前缀。

## §150 云机 BC 日志逐行时间戳（2026-11-12）

**现场**（用户贴的 worker 日志）：`[11:30:51] [worker] job …: BC start …` 之后是整片没有时间的
`[train]` / `[epoch …]` 行——「第 7 个 epoch 什么时候打完」无法与 hub 事件、隧道断连对齐。

**根因**：worker 在**本进程内**调 `train/bc.py::train`（`remote/bc_job.py`，torch / paddle 两个后端
同构），训练器的 `print` 直接落 stdout；`[worker]` 行的时间戳是 `bc_job` 的 `log=` lambda 自己加的，
训练器那几条走的是另一条路。

**改法**：训练器三处（`worker/train/bc.py`、`bc_paddle.py`、`device.py` 的退化 WARNING）统一走
`common.log.say()`——`[HH:MM:SS] ` 前缀 + `flush=True`，**正文一字不改**（`[train]` / `[epoch …]`
保持原位；设备退化那条的措辞是云端日志面板的抓取锚）。

**契约**：本地 `trainer/bc_loop.py` 按行首解析 `[epoch …]`（账本 `bc_epoch` 与 eval 边界都锚在
行首）⇒ 解析前用 `_strip_stamp()` 剥掉时间戳。不剥的后果是**静默停写**：本地训练看起来正常，
账本/面板却没有新行。用例：`tests/worker/test_bc_log_stamp.py`（`say` 格式 + 退化 WARNING 带戳）、
`tests/trainer/test_bc_loop_stamp.py`（带戳 epoch 行剥后仍匹配生产正则；无戳行原样）。

**生效面**：云机跑的是代码快照 ⇒ 需要有新快照的发布（控制台「重打快照」后再发 BC job）；
本地 BC 腿直接生效（顺带也有了时间戳，`log("[bc.py] …")` 不会双戳）。

**同日措辞修正（v6 fire 加权行）**：v6 的 fire 是 **3 类**（no-shot / before-turn /
after-turn），`fire_pos_weight` 只是「非 legacy 路径」的哨兵 `-1`——旧日志把它印成
`fire_pos_weight=-1.00（正例加权开启） … neg=111651 pos=0`，读者会以为加权没生效
（用户 2026-11-12 报障）。两行文案的唯一来源改到 `bc_core.fire_weight_log_lines`：
v6 印 `fire class weight=inverse-freq（3 类 · 强度见 weight_exponent）` + 三类计数；
legacy 二分类的原文案**一字不改**（历史产物/日志面板按它抓）。用例钉在
`tests/worker/test_bc_log_stamp.py`（v6 不得出现「正例加权 / pos=」；legacy 逐字相等）。

## §149 rollout 每轮 63s 的真因：串行 connect 的「每地址 timeout」× 无 IPv6 路由（2026-11-11）

> **本节更正 §148 的第 1、3 条修法**（探活 3s→8s、缓存探针 5s→15s 已收回）。
> §148 的第 2 条（ping 超时不摘权重账本）与 `node_slots` 取小仍然成立、保留。

**现场**：`o2-loot3` / `o2-notax3` 每轮 rollout **63.6s / 62.8s**，预期 <40s。分相计时
（`[dist] queue mode iterId=` 到首个 settle = 节点门；权重就绪到末个 settle = 真采集）：

| 课程 | 轮数 | rollout | 节点门 | 真采集 | 其余 |
| --- | --- | --- | --- | --- | --- |
| o2-loot3 | 23 | 63.6s | **43.4s（68%）** | 15.7s（25%） | 4.4s |
| o2-notax3 | 21 | 62.8s | **41.7s（66%）** | 16.3s（26%） | 4.9s |

节点门每轮跑 **2~3 次**（主采样波 + greedy 波 + 补波），每次 17~19s。
`compute_code_hash` 0.03s、`dirty_hash_files` 0.15s ⇒ 不是 codeHash 的锅。

**根因**：`socket.create_connection` 对 `getaddrinfo` 的结果是**串行**试的，而 `timeout`
是**每地址**的、不是总预算。本机没有到 Cloudflare 的可用 IPv6 路由：

```
kaggle 主机名 → 2606:4700::6810:e784  失败 8.00s
                2606:4700::6810:e684  失败 8.01s
                104.16.231.132        成功 0.21s
                104.16.230.132        成功 0.21s
一次 ping 分相：dns 0.04 / tcp 16.24 / tls 0.22 / send 0.00 / headers 0.53 / body 0.00
```

乘数关系实测：`node_ping` timeout=3 → **6.97s**，timeout=8 → **16.84s**；
`probe_weights_cached` timeout=5 → **10.82s**，15 → **30.83s**，120 → 42.87s。
`urllib` **每请求新建连接**（无池）⇒ 这笔税在 ping / 探针 / POST / 取任务 / 取结果上各交一遍，
`weights[rollout] -> kaggle (kept, 74.73s)` 就是这么来的。

**§148 为什么把墙钟推得更长**（天然对照，同一批课程、同一台机器）：
`o2-loot2` / `o2-notax2` it30–73 节点门 7~9s、rollout **39~41s**（达标）；it74/76 起门跳到
17~19s、rollout **53~95s**。抬预算没有减少失败，只是把每个黑洞地址的罚金从 3s 改成 8s。
「云机空载应答 0.9~2.7s」这个读数本身也是税后的——IPv4 直连只要 **0.21s**。

**权重握手 75s 的分解**（收回预算后、trainer 尚未重启时的现场，13:50–13:51）：
`weights[rollout] -> kaggle (kept, 74.92s)`、`-> gcs (purged, 74.81s)`，而同批
`self 0.06s / a96 0.58s / a97 0.64s`。75s ≈ **探针 30.83s（15s × 2 个 IPv6）+ 全额 POST
42.87s（timeout=120 时两个 IPv6 各由 OS 在 ~21s 放弃）**——探针超时 ⇒ 退化成整份上传 ⇒
节点收完才回一句 `kept`。两段都是同一笔税，竞速后各自降到 ~0.8s / ~0.2s。
这也说明**只收回 `rl-config.json` 的探活预算不够**：探针预算是代码常量，且 connect 本身
才是乘数 ⇒ 必须重启 trainer 才吃到修法。

**修法（本次落地）**

- `common.net_http.racing_create_connection`：Happy Eyeballs 式**并行竞速**。解析后按
  `(family, sockaddr)` 去重；**单地址直接走 stdlib 原路**（本机回环 / LAN 的 IP 字面量 ⇒
  零行为差、零线程开销）；多地址同时开拨，第一个成功的赢，`timeout` 变成**总预算**。
  输家（含主线程已放弃后才到的成功者）一律 `close()`；线程一律 daemon，解释器退出不被挂住。
- 接缝用 CPython 留好的那个：`HTTPConnection.__init__` 把 `_create_connection` 存成**实例**
  属性，源码注释明写「to allow unit tests to replace it with a suitable mockup」。子类只在
  `__init__` 里换掉它 ⇒ `connect()` 的 TCP_NODELAY / `_tunnel()` / TLS wrap 全部原样保留
  （重写 `connect()` 要自己复刻这三条，漏一条就是隐性回归）。
- `common.distribution._request`（节点通信**唯一**出口）改走 `net_http.racing_urlopen`：
  竞速 + 回环绕代理。hub↔worker 的本机面继续用 `net_http.urlopen`，那条
  `monkeypatch.setattr("urllib.request.urlopen", …)` 的缝不动。
- **收回 §148 的预算**：`STATUS_TIMEOUT_SEC` 8.0 → **3.0**、缓存探针 `min(15.0, …)` →
  **`min(5.0, …)`**；本地 `rl-config.json` 里的 `policy.statusTimeoutSec: 8` 覆盖一并删掉
  （它每轮热读，留着则代码收回等于没收回）。

**实测（真机、活节点、budget=3s，各 3 发）**

| 节点 | 解析地址 | ping 串行 | ping 竞速 |
| --- | --- | --- | --- |
| kaggle | 2×IPv6 + 2×IPv4 | 9.11 / 6.81 / 6.81s | **0.88 / 0.81 / 1.08s** |
| gcs | 2×IPv6 + 2×IPv4 | 7.05 / 6.78 / 6.81s | **0.80 / 0.78 / 0.91s** |
| a97 | 1×IPv4 | 0.11 / 0.01 / 0.03s | 0.02 / 0.06 / 0.02s |
| self | 1×IPv4 | 0.00s | 0.00s |

缓存探针同口径：kaggle 竞速 0.80~2.02s（串行 6.78~6.95s）。
注意 gcs 这次也解析出了 IPv6——**同一个 Cloudflare，DNS 答案会轮换**，所以「某台云机不交税」
只是当时的运气，不是它的属性（§148 期间 gcs 恰好只拿到 IPv4，0.43s）。

**顺带答清「集群充分利用了吗 / 是被慢节点拖累了吗」**：都不是。
329 轮 / 26500 局收下的份额：self 59.5%、mac 22.9%、a95 8.5%、a97 8.1%、a96 0.4%、
**kaggle 0.4%**、dsw 0.1%、**gcs 0**。mac/a95/dsw 现已停用；当前在线 24 槽、有效并发
E ≈ 14~15，而当前两门课里 self 一家占 ~83%。

- **kaggle 不是慢**：`avgElapsed=0.77s`/局（self 0.66s），但每门课只拿到 75~78 局——
  门 17s + 握手 31~75s，等它进场时配额已满、本轮已收工。它是**被门挡在外面**，不是拖累别人。
- **gcs 是永久拒收**：`diskFreeMB=2003` < `DISK_FLOOR_MB=2048` ⇒ `diskLevel=critical` ⇒
  每个 `/v1/task` 回 503（日志尾里 60 次）。它仍 `enabled: true`、仍进门、仍收权重、仍起 2 个
  worker。**本次不动它**（用户未选修法），但它是「在线槽位 24、有效 14」缺口的一部分。
- a96/a97 自报 `cpus=8` 而 config 钉 `concurrency=6` ⇒ 取小后是 6，不是瓶颈。

**未闭的环**

1. **没有连接池**：竞速只省掉 connect 段，TLS 0.22s + headers 0.53s 仍是每请求各交一遍。
   要再往下压得复用连接（或让节点门一轮只跑一次而不是每波一次）。
2. **gcs 磁盘临界**：清盘或调 `DISK_FLOOR_MB`（该值冻结，改它要另案）或停用该节点。
3. **代码改动要重启 trainer 才生效**（走控制台，别直接杀进程）。`rl-config.json` 的探活预算
   收回是热读的、立刻生效，但**不够**：探针预算是代码常量，connect 才是乘数（见上面 75s 分解）。

**验收**：`tests/common/test_racing_connect.py` 5 条（对 HEAD 验红：竞速符号缺失 +
`_request` 被黑洞串行拖住各 1 条），`tests/trainer/test_node_probe_budgets.py` 6 条随预算收回更新；
`nn-python-gate` 全量 **5886 passed / 11 skipped**；根项目 `bun run check` **2745 pass / 0 fail**。
（根门禁第一次报 exit 23 是**假红**：PATH 上的 bun 1.3.14 没有 `bun check` 内建子命令 ⇒
`bun check --no-script` 被当成「跑 `check` 脚本」自我递归，日志里几百行同样的脚本回显、零 fail。
换 `~/.bun/bin` 的 1.4.4 即绿 —— 与本次改动无关。）

## §148 云机 rollout 节点「经常断连 / 贡献度极低」：探活预算 3s、权重握手 50s、2 核被派 4 槽（2026-11-11）

> **⚠ 本节第 1、3 条修法已被 §149 更正并收回**：那 0.9~2.7s 不是隧道 RTT，是串行 connect
> 的 IPv6 税；抬预算只是把罚金放大。第 2 条（不摘权重账本）与 `node_slots` 取小仍成立。

**现场（kaggle 滚动机节点）**：面板读数“断连”，实际节点空载答 `/v1/ping` 就要 **0.9~2.7s**
（quick tunnel RTT），而派发/评估的探活预算是 **3s**。07/08/09 三个小时各
`[dist] node kaggle: ping failed — excluded this round` **84 / 97 / 88 次**；eval 侧同时
`连续 9 次瞬时失败（背压/瞬断）— 停派`、`让出在飞 4 槽 ⇒ c=0/4`。那份笔记本日志里 40 分钟
`gamesDoneTotal` 冻在 721、`inflight=[]`，就是「每轮都被判出局」的样子——节点健康。

**三条並存的结构成本**（实测数字）：

1. **探活预算太紧**：3s < 云端空载 p99。一次超时就进 `excluded`，而节点越忙越答不上 ⇒ 负反馈。
2. **权重握手每轮重来**：`weights[rollout] -> kaggle (kept, 54.6s)` —— `kept` 却是 54s，因为
   缓存探针的 5s 先超时、退回整份上传，节点收完才说「我本来就有」。权重只 **0.38MB**
   （50s ⇔ 6KB/s，不是带宽）⇒ 整轮在 `ready on 5/5 nodes in 54.69s` 上等它。P90「权重就绪」
   27.9s、max 356s，而 >20s 的慢握手 3 小时里只有 kaggle 257 次 / dsw 253 次、局域网节点各 2 次。
3. **2 个物理核被派 4 个槽**：`/v1/ping.cpus=2`（`physicalCores()` = min(物理核, cgroup 配额, 掩码)），
   而 rl-config 钉 `concurrency=4`、笔记本按 `effective_cores()`=4 起 worker ⇒ 4 个重型 native
   worker 抢 2 个核，父进程的事件循环被饿住 ⇒ 上面两条被放大。

**修法（本次落地）**

- `common.distribution.STATUS_TIMEOUT_SEC = 8.0` + `status_timeout_of(policy)`：**单一缺省**，
  派发 / 评估 / 批跑 / 评估自救扩容四处同读；policy 显式值仍优先。
- **ping 超时不再摘权重账本**：超时是「这轮够不着」，不是「重启丢了桶」——旧写法让下一轮
  重新握手（上面那条 54s 就是它）。真重启的证据是 codeHash/bun 不符；同 sha 手动重启仍有 409 自愈。
- 缓存探针预算 5s → 15s（超时的代价不是 5s，而是后面那次全额 POST）。
- `common.distribution.node_slots(configured, cpus)` = `min(config, ping.cpus)`；`_slot_count` 改用
  **物理核**（与 agent 的 `CPUS` 同口径），「满核」不再被读成「逻辑核」。

**未闭的环**：quick tunnel 本身就是结构成本（每次会话换 URL、RTT 1s 起步）；`id=kaggle` 被每个
会话复用、hub 注册 last-writer-wins ⇒ 两个会话同时活着时必有一个孤儿（keepalive 照打、0 局）。
固定入口（named tunnel / tailscale）与同 id 冲突单独评。

**验收**：`tests/trainer/test_node_probe_budgets.py` 6 条（对 HEAD 验红 5 条）+ `_slot_count` 物理核
用例；`nn-python-gate` 5881 passed。

## §147 自主云机离线包从不跑 greedy 语料：轮内补采集阶段（B 口径「挤进普通采样」）（2026-11-11）

**现场**：`o2-notax` 自主段 300 轮，课程写着 `greedy_quota: 12%`，云机日志全文 `greedy` / `argmax` /
`labelMode` / `teacher` **0 次**，账本只有 it1 的 `volume_stage_stats.greedy`（36 局）；it2–it300 一条都没有
（对照 `o2-loot` 45 次 / `o2-reflex` 39 次）。后果：熵 1.5484→1.5579 不降、rollout/eval gap 恒定 −7.84pp、
41 点平台期零突破 —— 部署口径（greedy）的失败从未进梯度。

**根因（不是那个 `export_bundle` 守卫）**：自主腿的一轮由 `remote/worker.run_job` 在云机内闭环
（`run_iter_rollout` → `run_training_core` 的 PPO），**trainer 不在场** ⇒ `trainer/loop_volume.py:851` 的
`_volume_collect_greedy` 与它那三处守卫（`greedy_quota is None` / stream raise / `collect_only` /
`export_bundle` 早退）一条都不会被执行到。那条 docstring「所有采集通道都支持 … `kind=iter` 云节点」说的是
**trainer 仍当编排者**的拓扑（trainer 本机跑 volume 采集，节点只跑派下来的 argv），与自主包是两件事 ——
这是本主题最容易浪费一天的坑。

**三条结构事实（决定了落点只能在轮内）**

1. 离线一轮是**原子**的：rollout 与 PPO 一次做完，`_run_iteration` 返回后再跑的局只能进下一轮；
2. 云机 rollout **走流式采集**：`worker/stream_collect.py` 把 spec 的 `argv` 当**每关模板**（局由调度器
   现场长、`_out_next = max(len(argv), top_out+1)`）⇒ 往 argv 里追加 greedy 行会被**静默忽略**，还会顶开
   `--out` 编号（这是「先试最小改法」会走到的死路）；
3. rollout 轮末是「**实产 == 声明**」逐位对账（`verify_shards` + `iter_expected_data_fp`）⇒ greedy 必须
   自己的 spec + 自己的产出根，不能和普通波共用一个目录。

**落地**

- 新模块 `worker/greedy_round.py`：`greedy_argv_rows()`（该关模板 → `retarget_argv` +
  `--teacher-argmax`）、`greedy_spec()`（显式 argv，不带 `volume`）、`run_greedy_round()`（波次循环 +
  结算 + 与 trainer 同键的 stats）。配额/分档/种子全部复用 `worker.greedy_quota` / `worker.volume_alloc` /
  `worker.volume_quota` 的纯函数，不另立第二份。
- 接线住新模块 `remote/offline_greedy.py`（**L4**，已登记 `tests/helpers/remote_dag.py`）：
  `collect_round()` = `run_iter_rollout` + greedy 波 + 并账，`remote/worker.run_job` 只留一行调用
  （作业壳 LOC 999 已顶预算，且这段与网络/校验/分叉无关）。顺序仍是 `run_iter_rollout` 之后、
  `run_training_core` 之前（长驻池仍在）；产出根 `<job>/greedy/wave{k}/`，`rctx` 已解析时经
  `scratch.batch_rel` 按相对位置镜像进轮 scratch ⇒ 仍在 PPO 的单一装载根里，`discover_shards`
  按路径序把 `greedy/` 排在 `w0/` 前。
- 回落成「原地」档（`scratch` 没解析）时 shard 会落在 PPO 装载根外：`_under_ppo_root()` 用 `shutil.move`
  搬进 `<shards_root>/greedy/`，搬不动**抛** `ProtocolError`（采到但训不到比不采更糟，而账本会好看）。
  `run_job` 里 `collector` 在场时 `volume_stage_stats` 由「覆盖」改「合并」—— 否则本行会把刚并进去的
  `greedy` 子键盖掉。
- `ctx.course is None`（课程对象缺席）⇒ greedy 静默不生效，只在 `plan_run` 里 WARN 一次
  （`ctx.greedy_course_warned`）——不 WARN 就重演「课程写着 12%、日志一个字都没有」。
- 进度**只认 `shard_dirs`、不扫盘**：换根档下 job 目录里没有 shard（扫盘会看到 0 局 ⇒ 一路空转到波次上限）。
- spec 两个新键 `greedy_quota` / `greedy_round_target`（`common/manifest.validate_rollout_spec` 白名单；
  缺席的旧包归一化输出**逐字节不变**）。

**B 口径（用户 2026-11-11 裁决「挤进去」）**：普通采样少采 greedy 那份，`per_stage_quota` 保持
**减量前**的整轮值 ⇒ 每轮训练样本数不变、其中 12% 是 greedy。云机侧上限 = `plan.total_target`
（不吃 `oversample_cap`，cap 仍进账本），分母 = **放大后**的整轮 target（用减量后的分母会把 12% 算成 13.6%）。
与在线腿的差异记录在案：在线腿采 100% + 12% 再让 PPO 逐关截断（顺序决定丢哪几片）；离线腿按 B 减量，
同一课程两腿的「每轮样本构成」**不是逐字节可比**。

**账本**：`greedy_quota_stats`（含 `sampling_report` / `greedy_report`）、`volume_stage_stats["greedy"]`、
顶层 `sampling_samples` / `sampling_games` —— 与 trainer 腿同键同名；`remote/train_core` 的 `iter_info`
透传与 `remote/artifacts.LEDGER_FIELDS` 三行是必须的（离线腿的 iteration 行由 `plan_run._checkpoint` 写，
不走 `biz/events.write_iteration`）。

**验收**：`tests/worker/test_greedy_round.py`（9 条：模板/行生成、B 上限、普通 seed 排除、停波三态、
stats 形状、硬配额响亮失败）+ `tests/remote/test_greedy_offline_wiring.py`（10 条：白名单与半份契约、
B 减量、`collect_round` 接线与并账、`_under_ppo_root` 搬迁、`copy_iter_metrics`、账本搬运、旧包不变）；
`nn-training/tests/remote` 全量 1859 pass。

**顺手拆掉两处会被门禁记账的重复**（改完 LOC/复用账本才绿）：`greedy_quota.report_brief()`
（`trainer/loop_volume` 与 `worker/greedy_round` 原本各抄一份 brief）、`rollout_argv.flag_value()`
（L0 下沉；`worker.plan._flag_value` 改成 import 别名，第三份副本会被「同名散落 ≥3 模块」抓住）。

**部署（不做就等于没修）**：`nn-training/**` 不进 codehash 集，但云机代码来自身 **`code.zip` 快照**
⇒ 控制台**重打代码快照** + 重启；云机按包 sha12 认领 ⇒ 已收官的 notax 不会自动变好，验证要新开课
（新 `out`/`traj` + DECISIONS 条目，AGENTS §15.5）。

**未验证**：真机一轮的墙钟增量（预计 ≈ 30 局 × 亚秒级，但 `放大×2` 之上再挤 12% 的实际 `wall_sec` 要等
P4 新腿读数）；以及课程 `soft=false` 时「greedy 三档填不满」是否会让整段失败——语义上应当失败
（与 trainer 一致），但离线腿一轮失败会烧掉 3 次重试预算，需在 P4 观察。

## §146 自主段自己打死自己：blob 缓存读命中不 touch ⇒ prune 砍掉 kickstart ref 锚点；重进拍把产物根降维（2026-11-11）

**现场**：用户报「自主云机 07:33 出错后一直没自行恢复，08:41 手动重跑 cell 才好」。日志
（`tmp/notebook-logs/kaggle/…-1andil.log`，时间戳 UTC，`23:33` = 北京 `07:33`）里是两条互不相干的
故障咬在一起：

1. `[23:32:55] it163 首批按本机宽度重铺` 与 `cache prune: 丢 2 个最旧的缓存条目` 同一秒，
   然后 it163 的 PPO 在 `_fetch_ref` 处 `ProtocolError: 没有 hub 地址（base_url 为空）却要下载
   /jobs/f33b4d93dd61696d/blob?name=ref` ⇒ `自主段在 it163 处失败` ⇒ `run_loop 退出 rc=1`。
   同一模式早在 `20:42:22`（o2-loot it184）就发生过一次，两次都是「prune 的那一拍 → 下一轮 ref miss」。
2. 失败后 `_run_auto` 立刻重进同一门课：`产物根: /dev/shm/battle2-offline`（**没有** `/o2-notax`），
   在那里读出 `本地产物齐全（it300）` ⇒ `本机段落已完成（it300 ≥ end_it300）` ⇒ `noop` rc=0 ⇒
   `段末摘要已补传：it300 noop` ⇒ 这份包被记进 `served`（`本会话已跑过这份包`）⇒ 队列全终态 ⇒
   每 15s 一拍空转到 300s 上限 ⇒ 会话自行收工。真段停在 it162/163。

**根因一（读命中不 touch）**：`blob_cache/<sha>` 的写路径（`_cache_blob`）与 code/ts_code 的命中
路径都按 A3 的规矩 `_touch` 了 mtime，唯独 `_resolve_blob` 与 `resolve_blobs_batch` 的**读命中**
分支漏了。段启动时 `_seed_ref_blob_cache` 种进 `blob_cache` 的 kickstart ref（0.4MB）此后每轮都
命中、却一次也没刷新 mtime ⇒ 在「三棵树合计 256MB、按 mtime 丢最旧」的 `prune_caches` 眼里，
它永远是最旧的那一件。opt 不会这样：`_seed_opt_blob_cache` 每轮重写（mtime 每轮变新）。
测量对得上：两次事故的会话分别跑了 ~97 / ~98 分钟才轮到它（prune 先吃真正冷掉的 code/ts 残留），
失守的时刻就是 prune 的「最旧」轮到锚点的那一拍。

**根因二（布局按本拍猜）**：`_run_auto` 传 `multi=len(tasks) > 1`。一门课跑挂后重进的那一拍，
清单里只剩它自己可领 ⇒ `multi=False` ⇒ `local_root_path` 把显式 `CFG.local_root` 原样当产物根
（单课语义），而那个**共享根**里躺着别的腿的 `it-300` 账本 ⇒ 「已完成」。会话开始时 3 门可领 ⇒
`multi=True` ⇒ 每门课一个子目录，所以**只有失败后的重进拍**会掉进共享根，看起来就像「错了就再也
不回来了」。8:41 手动重跑 cell 是新会话（3 门可领）⇒ 自动恢复。

**落地（锚点三层兜底 + 布局稳定，四刀一起上）**：

1. **不该丢** —— `download.py::_resolve_blob` / `resolve_blobs_batch` 的 cache 命中分支补
   `_touch(cp)`（与 `_cache_blob` / `_ensure_code` / `_ensure_ts_code` 同规，判据同源改一处必须
   改两处）。热件不再因为「只看不写」而被当成最旧。
2. **不许删** —— `prune_caches(..., keep=…)` + 纯函数 `download.anchor_shas(manifest)`
   （只认 64-hex 的 `ref_sha`/`demo_sha`/`opt_sha`/`init_weights_fp`；`bc`/空串是哨兵）：manifest
   点名的那几件**永不参与淘汰**，哪怕它是最旧的。光锚点就超预算时不删、打一行
   「锚点件 X MB 不可回收」（静默超限和静默删锚都是事故）。两个 prune 调用点
   （`_ensure_code` / `_ensure_ts_code`）按各自那一轮的 manifest 传。
3. **丢了能补** —— `plan_handoff._reseed_anchors`：`plan_run._run_iteration` 每轮开跑前调一次，
   `blob_cache/<sha>` 不在时才从产物目录 `ref_weights.json` / `demo.npz`、包根 `blob.ref` 重种。
   只看「在不在」（命中路径一个 `stat`，不哈希不写盘），所以每轮调不构成开销；它管的是前两道
   都兜不住的情形（被外部清、盘满被系统清）。
4. **布局稳定** —— `offline_boot.session_multi(courses, served)` 纯函数：`multi` = 「本会话见过
   几门课」（`tasks ∪ served`），不再是「本拍有几门」。重进拍落回 `<root>/<course>`，续跑点回到
   it162，不再撞共享根里别的腿的 it300。

**为什么是三层而不是挑一层**：① 靠 touch = 概率；② 靠 keep = 保证「不丢」，但补不出已经丢的；
③ 靠重种 = 自愈，但前提是本地还有字节源。2026-11-11 这次的现场三条都缺，所以三条一起补：
任一条独立到场都能让 it163 那一拍活下来，叠起来才是「出事了下一轮自己站起来」。

**被否决**：只加 touch（概率降到很低但非零，且完全无自愈）；把锚点搬进独立 `anchor_store/`
（`plan/` 级结构改动、查找链多一源、磁盘按段无上限，为 0.4MB 掀整条链不划算）；放大 256MB 预算
或按子树各给一份（上限会悄悄 ×3，A3 已否决，且锚点仍在同一个池里被挤）；失败后不记 `served`
强制重试整段（重跑 rollout 白烧 33s/轮，且治不了根降维）；只加告警（它本来就不是偶发抖动）。

**验收**：

- `tests/remote/test_cache_persist.py`：读命中 touch ×2（改动前红：`mtime` 不动）·
  `prune` 不删锚点 · 锚点占满预算时「不删 + 响亮说明」· `anchor_shas` 只收 64-hex ·
  `_reseed_anchors` 清空缓存后**零网络**补回（并当场跑通 `_resolve_blob` 的 `cache` 命中）·
  在就不重写（`mtime` 不变）。
- `tests/remote/test_plan_run_split.py`：`_run_iteration` 必须每轮调 `_reseed_anchors`（AST 守卫，
  删掉这条兜底即红）；交接面门面 19 → 20 名。
- `tests/common/test_offline_task_queue.py`：重进拍布局不降维（改动前红：`multi=[True, False]`）。
- 门禁：`tests/remote + tests/worker` **3380 passed / 1 skipped**（skipped = 无 paddle）·
  `tests/common{,_layer,_progress_hook}` 全绿 · ruff / mypy 干净 · 根 `bun run check` 2737 pass。

## §145 采样节点远控重启：受监护模式退出，由 rollout_node 重新拉起（2026-11-09）

**问题**：`rollout.ipynb` 的 `rollout_node` 是 sampler-agent 的外部监护者。agent 的
`/v1/restart` 原本会 spawn detached child 自交接；两者同时存在时，child 与 supervisor 新拉起的
agent 抢同一个端口/单实例锁，远控重启会把节点打崩或留下孤儿。停 cell 也未必能杀到 detached child。

**落地**：

- `rollout_node._start_agent` 注入 `SAMPLER_SUPERVISED=1`（与 `tools/agent/restart-guard.ts` 的
  `SUPERVISED_ENV` 逐字对齐）。
- agent 收到 `/v1/restart` 后完成可选 `pullBranch` 的 fetch/reset，停监听、删锁、收 worker 池，
  以 **75**（EX_TEMPFAIL）退出；**不 spawn detached child**。控制台启动链未设该 env，仍走原自交接。
- supervisor 将 75 识别为计划内重启：重新拉起并加载盘上新代码，**不吃** `restart_limit` 的崩溃预算。
- 手动兜底：停 cell（unregister + 杀当前 agent）后重跑 cell；git clone 分支现在检查
  fetch/checkout/reset 返回码，失败即 `SystemExit`，不静默跑旧代码；同 kernel 重跑先清空
  `remote.*` 模块缓存。`code_zip` 仍复用已解压目录，更新离线包需换 `code_dir`/清目录。

**被否决**：让 supervisor 收养 detached child（跨进程 pid/端口，复杂且仍有竞态）；让 notebook
启动链继续自交接（与现有 supervisor 抢锁）。

**验收**：`tests/remote/test_rollout_node.py` + `test_rollout_node_notebook.py` 105 passed；
`tests/dist-agent.test.ts` / `tests/agent/restart-guard.test.ts` 30 passed；根 typecheck 绿。

## §144 采样节点隧道静默死自愈：进程退出/公网连败判死 → 归一「无隧道」（2026-11-08）

**现场**：DSW 上 `ps aux | grep cloudflared` 无进程；训练机侧 DNS=NXDOMAIN、直连=530、
经代理=TLS 失败，而同网 kaggle quick tunnel 正常。节点日志仍每拍 `alive` / `action=updated`，
dashboard 池显示「无 ping · 无历史」。根因：监护循环只判「URL 为空」补拿、「URL 字串变化」换名；
静默死的隧道 URL 不变、`cf_log` 尾部仍是旧域名；keepalive 只 ping `127.0.0.1`，与隧道无关。

**落地**：

- `_tunnel_dead(link,url,cfp,agent_ok,probe_fails)` 纯函数：cloudflared 通道且 url 非空时，
  `cfp is None / poll() 非 None` 即死；进程活着则要求**本地 agent 健康 + 公网探针连续 3 次失败**。
  tailscale 通道（`cfp=None` 是正常态）与空 URL 一律不判。
- 判死后归一：`_terminate(cfp); cfp=None; url=""; reg_state["url"]=""; next_tunnel_try=now`，
  复用既有补拿闸（`attempts=1`、`wait_timeout=30s`）重建；`should_register` 自然为真 ⇒ 重注册。
  不新增 `force` 参数（quick tunnel 每次随机域名；同名时 hub ping 门也早已决定写不写盘）。
- `_open_cloudflared_once` 判据从 `cfp is not None` 改为 `cfp.poll() is None`：死进程对象
  否则会永久短路重建（把「判死」修好也建不起新隧道）。
- `_public_ping`：复用 `common.distribution.node_ping`（hub ping 门同口径），**包在
  `_public_net()` 里**——userspace tailscale 会把 `HTTP_PROXY` 指到只转发 tailnet 的代理，
  不还原就会把健康隧道连续判死。节拍 `TUNNEL_PROBE_SEC=60s`、`TUNNEL_DEAD_STREAK=3`。
- 重建顺序：先 `_terminate` 再 `_ensure`（避免新旧 cloudflared 写同一 `--logfile`，
  让 URL 提取读到交错内容）。
- LOC 预算把日志/健康工具拆到 `remote/rollout_tunnel.py`（`rollout_node` 998 → 979，新模块 89）；
  URL 提取复用 `remote.push_tunnel.tunnel_url_of`，不再有第二份 `trycloudflare` 正则。
  `remote_dag` 账本：`rollout_tunnel` **L1**、`rollout_node` **L1 → L2**。

**被否决**：`should_register(force=True)`（多余 API 面）· 只靠公网探针（一次 530/超时是常态，
且代理姿势会制造假阳性）· 把本地 `_ping` 当隧道证据（就是本 bug）· 外层再 `_reset_cf_log`
（`_ensure` 每 attempt 已轮转）· 额外退避机制（沿用 60s 节拍 + 单 attempt 上界）。

**边界**：只覆盖 cloudflared 通道；**tailscale 静默死仍是盲区**（唯一证据是 hub ping 门）。
检测时间：进程死 ≤1 拍（10s）；进程活但 URL 不通 3×60s。补拿最多阻塞监护循环 30s（既有行为）。

**验收**：`nn-training/tests/remote/test_rollout_node.py` 新增 **4 条**（死进程必重建 /
`_tunnel_dead` 全组合 / `_public_ping` 上下文与异常 / `run()` 假时钟：死进程 → 重建 + 重注册
URL 序列）；聚焦 87 passed、`tests/remote/` 1835 passed；NN 完整门禁 **5786 passed / 11 skipped**
（90s）、根 `bun run check` **2672 pass / 0 fail**（2683 tests）。
**真机验收未做**：需在 dsw kill cloudflared 后观察一个监护周期内恢复。

**全文** → `plan/rollout-node-tunnel-death-blindspot.plan.md`；决策 →
`DECISIONS.md` §2026-11-08-goalnn-rollout-tunnel-silent-death。

## §143 空隧道 URL 不注册 + cloudflared 三段自救（2026-11-07）

**现场**：DSW 上 cloudflared 起后 **16s** 退出，日志停在
`Requesting new quick Tunnel on trycloudflare.com...`；采样节点在 30/60/120s 反复向 hub 发
**空 URL**（每次 400），而 `reg_state["authKey"]` 始终为空 ⇒ `should_register` 恒真 ⇒
每一拍都重发。现场只能从 `_wait_tunnel_url` 的空串与 hub 的 400 反推，cloudflared 为什么死
（rc / 死因 / 日志尾部）一个字都没有。

**根因**：

1. **空 URL 没有硬闸**：`_open_cloudflared` 把 `""` 直接交给注册，hub 只能 400；而失败路径
   不写 `reg_state`，下一拍仍满足 `should_register`。
2. **一次 attempt 一个进程，死了不重开**：`_wait_tunnel_url` 对「进程退出」与「超时」同一出口，
   没有 rc、存活秒数、死因；cloudflared 短暂退出就等于本会话没有隧道。
3. **422 回落的判据错在 URL**：tailscale 的 URL 非空、但 cloudflared 进程根本没起时，
   旧逻辑不会去起 cloudflared；反过来 cf 失败时也没有反向回落 tailscale。

**落地**：

- `_try_register_once()` 是注册唯一入口：`url` 为空直接返回
  `kind="nourl"` / `status=0` / `capabilities: []`，**零 HTTP、不写 `reg_state`**；`run()` 据此走
  「等隧道补拿」而不是注册退避。
- `_banner_lines()` 在空 URL 时不打印 `{"nodes":[...]}` 手工片段（粘进配置必 400），改打
  「不要手工登记 + 每 60s 重试 + 看 cloudflared 日志尾部」。
- `_ensure_cloudflared_url()` 每次 attempt 都起**新进程**，3 段阶梯：
  ① 预检首选姿势 + `http2` + `v4`；② 另一姿势 + `http2` + `v4`；③ **回到首选姿势** +
  不指定 protocol/edge（交给 cloudflared 自选）+ debug。每段先轮转/清空 `cf.log`（否则读到
  上一次的死域名），失败打 `rc`、存活秒数与 `_dead_reason()`，统一 dump 尾部 6 行；URL 只有
  `cfp.poll() is None` 才采用。
- `_net_probe()`：`inherit` / `direct` 都用**代理感知的 HTTPS**（`direct` 显式 `ProxyHandler({})`），
  原始 TCP 只诊断 `region1.v2.argotunnel.com:7844`，不参与姿势选择；`direct` 子进程走
  `_direct_env()`（摘代理键、保留/补 localhost 的 `NO_PROXY`，不改全局 `os.environ`）。
- `_open_cloudflared_once()` 的判据是 **`cfp` 而不是 `url`**：422 时 `current_url` 可能是非空
  tailscale URL，但仍必须起 cf；cf 全败则清空 URL 并立即停止自动注册（不再用旧 tailscale
  URL 发第二次必然 422 的注册）；cf 成功但重注册仍 422 同样停止。反向：cf 空且 tailscale
  可用时回落 tailscale；`link=cloudflared` 强制时跳过。
- 监护循环按**墙钟**每 60s 补拿（`TUNNEL_RETRY_SEC`），补拿 `wait_timeout=30s`（不阻塞 10s 拍）；
  空 URL 在 `should_register` **之前**短路。新 URL / authKey 变化清 `next_retry`。

**被否决**：空 URL 也注册（hub 400 是确定的，且把本地失败伪装成远端错误）· 只把
`_wait_tunnel_url` 的 90s 调大（本事故 16s 就退出，等更久不赚）· 第 3 次重复第 2 姿势
（debug 应落在最可能成功的姿势）· 用原始 socket 选姿势（不读代理，inherit/direct 必然同结果）。

**验收**：`tests/remote/test_rollout_node.py` 新增 21 条（空 URL 硬闸 / 空 URL 多 tick 不注册 /
横幅 / direct env / 三段阶梯 / 活进程校验 / 死 URL 不采用 / 422 全败不再二次注册 /
日志轮转 / 死因 / 代理感知预检 / 422 与反向回落）；
`tests/remote/test_rollout_node_notebook.py` 的顺序契约改为「run 先读凭据、`_open_tailscale`
内才 ensure」；聚焦 89 passed（含文本断言预算护栏）；NN 完整 gate（ruff + mypy + pytest +
e2e）73s 全绿，根 `bun run check` / `bun run build` 绿。**真机验收未做**：
需要现场 kill cloudflared / 出网受限机器各跑一次。

**全文** → `plan/rollout-tunnel-url-retry.plan.md`；评审 → `plan/rollout-tunnel-url-retry.review-bf.md`；
决策 → `DECISIONS.md` §2026-11-07-goalnn-rollout-tunnel-url-retry。

## §142 死租约周期清扫：回收从「有人 claim」改成 `peek_jobs` 每拍顺手收（2026-11-07）

**现场**：z11-bc it1（job `692baf378fb3c60f`）22:59:34 回传被掐后 **9h19m** 零认领；同期四门
并行腿每小时各 22–24 次 claim。`_reclaims` 全程 0，08:18 重新 claim 时才变 1 ⇒ 回收发生在
「有人 claim」那一刻。

**根因**：`_collect_expired_locked` 只有两个调用点——`_claim_locked` 的 `recovering` 分支与
`lease_worker`；而 `lease_worker` 只被 `inflight()`（**活**租约）逐个调到。回传失败的 worker
留下 `_claimed` / `_computing` / `_ready` 三份残留，`job_priority` 先判 `ready` ⇒ 这份 job
永远是 `low`；四门课每 2 分钟各产一个 HIGHEST ⇒ 没人 claim 它 ⇒ 永不回收 ⇒ 残留永在。

**落地**：`LeaseMixin.reap_dead_leases()` 持 `_lock` 一次枚举死租约并逐个走
`_collect_expired_locked`（stale 记录 / 毒包计数 / 账本事件的唯一实现）；
`QueueClaimsMixin.sweep_dead_leases()` 遍历课程、按模块级 `SWEEP_MIN_SEC=1.0` 节流，
唯一挂点是 `peek_jobs`（云 worker 每轮必调）。`queue_state` 保持只读（观测簇的契约），
`claim_next` 不挂（生产已零调用点）。

**熔断告警**：清扫可能把「认领后零回传」第 3 次直接收满，因此 `_announce_freeze` 必须在
回收那一刻喊；等下一次 claim 才喊，可能永远没人来（`test_poison_freeze` 的日志用例抓到）。

**边界**：BC 的 900s 进度让出从「有人 claim 时」变成「每拍都可能」——死 worker 仍先撞
300s 过期；健康但 epoch >15min 的 BC 会被自动让出（既有语义节拍化，另条再调窗）。push
过期回收不豁免；单课程模式照常工作。

**测试**：`tests/hub/test_dead_lease_sweep.py` 7 条（主用例 / peek 挂点 / 活租约 / 三次冻结 /
已结算 / 节流 / BC 进度让出）；守卫 `test_hub_queue_split`（130→131、QueuePeer 82→83、
`STATE_WRITERS` 的 `_sweep_at`）与 `test_hub_job_store_split`（64→65）同改。

**全文** → `plan/dead-lease-sweep.plan.md`；决策 → `DECISIONS.md`
§2026-11-07-goalnn-dead-lease-sweep。

## §141 BC 每-epoch 回传的隧道丢包：失败进 backlog 重放 + hub 按 epoch 幂等 + 迟到行不派 eval（2026-11-04）

**现场**：用户问「控制台 BC Epoch 区为什么 ep2/ep4 各显示两行」。查 `bc-v6-train`
（2026-11-04 22:2x，Kaggle 节点 → 本机 hub 走 cloudflared）：

* 账本 `tmp/bc-v6-train/training_log.jsonl` 里 ep2 有两条（ts 差 0.5ms，同一轮 poll 写入）、
  ep4 有两条（差 15s），指标逐位相同；源头 `remote-jobs/<jid>/bc-metrics.jsonl` 同样 6 行 4 个
  epoch（hub 侧 ts 差 5.4s / 7.3s ⇒ **两次独立 POST**）；
* 同一份账本里 **ep5 整行缺失**，`bc-resume.json` 从 4 直接跳到 6；
* 云机日志（`tmp/notebook-logs/kaggle/…`）：`WARN: epoch 3/5/7 回传失败(HTTP 530)`——而 ep3
  在 hub 文件里**存在**。

**根因**：`HTTP 530` = cloudflared 隧道错误，两种形态都出现了：**请求已到 origin 并落盘、
响应丢在隧道上**（worker 重试 ⇒ 同一 epoch 写两行），以及**请求根本没到 origin**（两次尝试都
失败 ⇒ 那一行永久缺失，`hub/store_results.py` 只 append，`remote/bc_job.py::_bc_post_epoch`
只重试 2 次后就放弃）。控制台是 1:1 忠实渲染（`ledger.ts::bcRowsFromLedgerTail`），所以
重复/缺失都是数据面的事实，不是 UI bug。

**落地**（不新增端点，重放走同一个 `POST /jobs/{id}/epoch`）：

* `remote/bc_job.py`：`_bc_post_epoch` 返回 `bool`；失败的那一份 body 进 `pending_epochs`
  （`BC_EPOCH_BACKLOG_MAX = 8`，超限丢最老并告警），**下一次回传成功后**与**训练收尾时**各
  重放一次（`_bc_backlog_replay`，遇仍失败即停，不捶隧道、不阻塞训练）。
* `hub/store_results.py`：指标行**按 epoch 幂等**（`_append_bc_metric_row`，同 epoch 已有行即
  跳过）——这是重放的安全前提，也顺手治了 ep2/ep4 那种重复行；**迟到的旧 epoch 不倒回
  resume**（`epoch < 现存 resume epoch` 只补指标行）——否则 ep6 之后补 ep5 会让重启从 ep5
  重训。
* `trainer/bc_ingest.py`：`BcWait.last_epoch` 判「回头行」（`ep < last_epoch`）⇒ 账本照收、
  **不派 eval**。`run_epoch_eval` 取的是 hub `/resume`（已前进到最新），拿它冒充旧 epoch 的
  结果比缺一行更糟。

**被否决**：① 新开 `POST /jobs/{id}/bc-metrics`（metric-only 补发）——语义更纯，但要动
hub 路由面 + `_HubQueue` 门面 + 四份 AST 守卫，且 backlog 里只存指标就够，却拿不到
「同一份 body」带来的幂等语义；② 只把重试次数加长（30s 级）——隧道抖动可持续几分钟，
而且把训练阻塞在隧道上；③ 控制台按 `(it, epoch)` 去重——掩盖缺行，且会让「补发没到」
更难被发现。

**边界**：backlog 只活在进程内（worker 重启会丢，但那时本来就从 resume 重训，会把丢的
epoch 重算重发）；收尾补发也失败 ⇒ 留一行 WARN，那几行账本仍是缺的（不伪造）。

**验收**：`tests/hub/test_bc_resume_store.py`（同 epoch 重放只一行 / 迟到 ep5 不倒回 resume）·
`tests/remote/test_bc_epoch_backfill.py`（530 ⇒ `False` · 重放逐条 · 仍断则整批保留 · 有界）·
`tests/trainer/test_bc_ingest_backfill.py`（迟到行入账但不派 eval · 正常整批增量不被误判）·
`e2e/test_bc_epoch_e2e.py` · `tests/hub` + `tests/remote` 全量 2337 绿。

---

## §140 采样节点 workers 用满全部核：不套训练侧 `cpu_worker_slots` 的「留 2 核」（2026-11-04）

**现场**：DSW 8 核，启动行 `workers=6（platform_utils cores=8）`。用户口径：
「8 核机器为什么只起 6 个 workers？要用满所有核心！」

**根因**：`remote/rollout_node.py::_slot_count` 缺省走 `cpu_worker_slots()` —— 那是**训练侧**
口径（>4 核时 `max(cores−2, 0.8×cores)`，留 2 核给数据回传）。采样节点只跑采样/评估，
这条预留不该套用。

**落地**：`_slot_count(0)` 直接返回 `effective_cores()`（容器配额/亲和掩码取小后的**全核**）；
`CFG.workers > 0` 仍完全照填；`platform_utils` 导入失败的内联回退同样全核。训练侧
`cpu_worker_slots` **不动**（96→94、40→38 等既有口径保留）。

**验收**：`tests/remote/test_rollout_node.py` 新用例 —— 8 核缺省 ⇒ 8；显式 3 ⇒ 3。

---

## §139 下载全链自动重试：候选一轮全挂退避后整轮重来（2026-11-04）

**现场**：DSW 上 cloudflared 三源并行测速全是 `0.0MB/s`（瞬时出网抖动），直连下载
`connect-timeout 8s` 失败后链路直接放弃 ⇒ 无 URL、注册 400。旧逻辑每个候选只试一次，
一次抖动就判死刑。

**落地**（零配置，无新开关）：

* `remote/node_toolchain.py::download_retry`：每轮按测速顺序把候选**全试一遍**，全挂则
  退避（2s / 5s）后整轮重来，缺省 3 轮；每跳 curl 另带
  `--retry 2 --retry-delay 1 --retry-connrefused`（秒级抖动就地重试）。
  cloudflared 下载改走它（成功返回所用 URL）。
* bun 官方 install.sh：同样的 3 轮 × 全部 `GITHUB` 基址（直连 + 内置镜像）；npmmirror
  二进制回落 2 轮。
* `ipynb/rollout.ipynb` 源码归档：`_DL_ROUNDS=3` / `_DL_BACKOFF=(2, 5)`，一轮全挂退避后
  重下；每跳仍带 HTTP/1.1 + 60s 低速放弃（§137），坏 zip / 越界归档照旧换下一源。

**验收**：`tests/remote/test_rollout_node.py`（cloudflared 第一轮三源全挂 → 第二轮命中
镜像即装好；bun 安装器按 3 轮重跑）、`tests/remote/test_rollout_node_notebook.py`（归档
首轮失败 → 次轮成功）；ruff / mypy 绿。

---

## §138 cloudflared 发现不许读登录 shell 的 stdout：DSW 横幅被当路径（ENAMETOOLONG）（2026-11-04）

**现场**：DSW 上 clone / bun 都通了，cloudflared 却报
`cloudflared 启动失败: [Errno 36] File name too long: '╰────…╯'`。根因不是二进制坏了：
发现逻辑用 `bash -lc 'command -v cloudflared || true'`，而 DSW 的**登录 shell 先打一屏横幅**；
`command -v` 没找到时 stdout 仍是横幅（非空）⇒ 旧代码把末行（边框线）当路径传给 `Popen`。

**落地**（`remote/rollout_node.py::_find_cloudflared`）：

* 发现链：显式 `CFG.cloudflared_path` → `shutil.which("cloudflared")` →
  `/usr/local/bin` · `~/.local/bin` · `~/bin`；只认 `isfile + X_OK`。**不 spawn 登录 shell**。
* 显式路径不可执行时打一行（`cloudflared_path 不是可执行文件`）并回落到自动发现；
  都没有才走公网下载安装（§135/§136 的换镜像 + 测速逻辑不变）。

**验收**：`tests/remote/test_rollout_node.py` 两条新用例 —— 横幅 stdout 不产生路径
（且发现阶段不调 `_sh`）；显式可执行路径优先。ruff / mypy 绿。

---

## §137 镜像 clone 仍会挂：git 降 HTTP/1.1 + 低速 60s 放弃 + 源码归档 zip 自动兜底（2026-11-04）

**现场**：§135/§136 的自动换路在 DSW 上仍失败：gh-proxy 的 `git clone` 探活通、但大包传输
挂满 900s；ghproxy.net 直接报 `RPC 失败。curl 92 HTTP/2 stream 0 was not closed cleanly:
INTERNAL_ERROR (err 2)` / `unexpected disconnect while reading sideband packet` /
`fatal: 过早的文件结束符`。两个镜像的 `/archive/refs/heads/<ref>.zip` 实测都是 HTTP 200
`application/zip`（约 1.7MB）—— 坏的是 **git smart HTTP 的 HTTP/2 长连接**，不是镜像本身。

**落地**（`ipynb/rollout.ipynb`，仍然零配置）：

* **git 一律 HTTP/1.1**：clone / `ls-remote` 探活 / 已有仓库的 fetch 都带
  `-c http.version=HTTP/1.1`（镜像代理的 HTTP/2 多路复用不可靠）。
* **低速即弃**：`-c http.lowSpeedLimit=1024 -c http.lowSpeedTime=60`，单源 clone 墙钟上限
  从 900s 收到 240s —— 墙掉的链路约 60s 就换下一跳，不再白占 15 分钟。
* **源码归档兜底**：所有 git 候选都失败（或探活全灭）⇒ 按**同一批源**依次下
  `https://github.com/<owner>/<repo>/archive/refs/heads/<ref>.zip`（再退
  `/archive/<ref>.zip`）：`curl --http1.1 --connect-timeout 8 --max-time 600
  --speed-limit 1024 --speed-time 60`；校验 zip → 拒收越界成员/坏 zip（换下一源）→ 剥掉顶层
  `<repo>-<ref>/` → 铺进 `code_dir`。**没有 `.git` 也能跑**（采样节点不依赖 git 历史，
  `_head` 记空；`gitShortHash` 回落 `unknown`，只有手动 pull 端点不可用）。
* 归档不带 token（镜像不转发认证）⇒ 私有仓仍只有 `code_zip` 或直连 + `github_token` 两条路。

**验收**：`tests/remote/test_rollout_node_notebook.py` 的 HTTP/1.1 + 低速参数、归档候选
（直连/镜像 × 两种路径形态）、真 zip 解压剥顶层、越界路径拒收；ruff / mypy 绿。

---

## §136 镜像候选并行测速：256KB Range 小样排序，快者先用（2026-11-04）

**背景**：§135 的自动换路是「串行、先通先用」—— 墙掉的链路每个还要等 25s（clone）或 8s
（cloudflared），且先通的镜像不一定快。用户口径：「镜像探测并行，能测速取最快镜像站吗？」

**落地**：

* `_speed_probe`：`curl --range 0-262143 -o /dev/null -w "%{size_download} %{time_total}"`，
  按字节/耗时算 B/s；不可达/超时 ⇒ 0。HEAD 只测延迟、不代表带宽，所以用 Range 小样。
* `_rank_fastest`：`ThreadPoolExecutor` 并行跑所有候选的 `_speed_probe`，按吞吐降序；
  测不出的保持原序殿后；日志一行 `bun/cloudflared 测速: <候选> x.xMB/s · …`。
* **cloudflared**：先排序再按序下载，失败顺延下一跳（仍带 `--connect-timeout 8`）。
* **bun**：先排序 `GITHUB` 基址（测速 URL = `releases/latest/download/<target>.zip`），
  再按序跑官方 install.sh；仍失败 ⇒ npmmirror 二进制。
* **clone**（cell）：`_probe_clone` 并行 `git ls-remote`（25s 封顶），`_rank_clone_candidates`
  按耗时升序；clone 失败顺延下一候选（清掉本次新建的半成品目录再试）。`github_token` 仍只
  注入直连候选。

**代价**：启动多 ~1–2s、每个候选多 ~256KB 探测流量；换来不排队等墙掉的链路、且走实测最快的镜像。
**被否决**：并行整份对冲（同时下载完整产物取最先完成）—— 流量 ×N，收益只是省一次小样探测。

**验收**：`tests/remote/test_rollout_node.py` 的 `_speed_probe` / `_rank_fastest` /
cloudflared「最快先下、失败顺延」；`tests/remote/test_rollout_node_notebook.py` 的 clone
并行探活（Barrier）+ 按耗时排序用例。§135 的自动换路与可选覆盖口子不变。

---

## §135 采样节点在 GitHub 不可达环境（阿里云 DSW）的取件链：默认自动换镜像 + bun npmmirror 回落 + `code_zip`（2026-11-04）

**现场**：阿里云 DSW 上跑 `ipynb/rollout.ipynb` —— `git clone` 报
`GnuTLS recv error (-110): The TLS connection was non-properly terminated`；`curl bun.sh/install`
卡 132s 后 `Failed to download bun from github.com/oven-sh/bun/releases/...`。大陆云机到
`github.com:443` 的直连是常态超时，而 cell 原来只有直连一条路（bun / cloudflared 也都钉死在
GitHub Releases）。**结论：不是平台坏了，是取件链缺镜像口子。**

**默认行为 = 自动换路，不需要填任何开关**（2026-11-04 用户口径：「不要让我填开关，代码里自动尝试」）：

* **clone**（cell）：`_clone_candidates` 给出「直连 → 内置镜像 `gh-proxy` → `ghproxy.net`」，
  逐个 `git ls-remote` 探活（25s/个）后 clone 第一个通的；`github_token` 只注入直连候选。
* **bun**：`_github_direct_ok()` 6s 短探针；直连不通就带 `GITHUB=<镜像>` 重跑官方 install.sh
  （它认这个环境变量），仍失败 ⇒ npmmirror 二进制（`_bun_target` / `_latest_bun_version` /
  `_install_bun_mirror`；`-baseline` 判据与官方脚本相同：CPU 无 AVX2 才用）。
* **cloudflared**：`_github_candidates` 的每个候选带 `--connect-timeout 8` 依次下载 ——
  直连墙掉 8s 内就换镜像，不再等一次 2 分钟级超时。

**可选的覆盖口子**（留空即可，**不是联网的前提**）：

* `github_base`：显式镜像基址（自建/别家）；给出后它排最前、直连兜底。
* `bun_mirror`：bun 二进制镜像目录（npmmirror 布局）。
* `code_zip`：本机已上传的仓库归档（zip/tar.gz，**仓库根打包**）⇒ cell 跳过全部 git 操作
  （`.git` 都不需要）；私有仓 / 完全离线环境的兜底。
* `net_proxy`：出站代理；clone / 公网下载 / 隧道安装共用，`NO_PROXY` 合并平台原值 + 回环 + hub 主机。

**顺带修的引导期缺陷**：`tailscale_boot.platform_net_env()` 在「从未注入过代理」（kernel 模式 /
`ensure` 未跑）时，会按空快照把环境里的代理变量**清空** —— 用户自带的代理在首次公网下载前就被
抹掉。现在空快照 ⇒ 原样放行（docstring 一直写的是「没有注入时是空操作」）。

**验收**：`tests/remote/test_rollout_node.py`（无配置也试内置镜像 / 显式优先 / 环境变量回退 /
bun 安装器自动带镜像 / cloudflared 自动换源 / semver 挑版 / target 表）+
`tests/remote/test_rollout_node_notebook.py`（cell 的 `_clone_candidates` 行为 + clone 前
`ls-remote` 探活的 AST 守卫）+ `tests/remote/test_bootstrap_proxy.py`（未注入 noop）。

**被否决**：把 clone 逻辑收进 `remote/rollout_node.py`（import 发生在 clone 之后，鸡生蛋）；
镜像转发私有仓认证（公开加速不接）；从 hub 拉全仓（`GET /code` 只有 Python 侧，TS 运行时只随
具体 job 下发 —— 取舍见 §78）。

---

## §134 分析列全量聚合随体回传：一轮一行 `eval_agg`（2026-11-03）

**用户口径**：逐局仍走白名单（`EVAL_ROW_WIRE_KEYS`，体积一字不变），但**每个 it** 把整轮的
分析列（`cellsVisited` / `idleTicks` / `wallPressTicks` / `powerUpsSpawned` / `aimMisses` /
`moveHist` / `exposureByKind` / `killOrder` …）聚合成一行传回 hub，不必等离线包。

**行**：`{"event":"eval_agg","iter","wver","time","games","stages","nodes","analysis"}`。
`analysis` 只含**非白名单**字段（逐局已有的不再重复）：数值 → sum/mean/min/max/n；bool →
`true/n`；字符串 → 值计数；数字列表 → 逐位求和；字符串列表 → 元素计数；嵌套 dict →
递归求和；`None` 不计。字段名排序、按 `(iter, wver)` 分组 ⇒ 同一批行任意落盘顺序得到逐字节
相同的行。体积上界 64KB，超了按字段体积从大到小丢并记 `truncated`。

**落点**：`remote/deliver_wire.py::aggregate_eval_rows`（纯函数，L0）→
`remote/deliver_parts.py::eval_rows_for` 在**截断前**的全量行上算，返回 `逐局 + summary + agg`
（聚合不占逐局上界）→ hub `merge_eval_rows` / `append_eval_aggs` 并进课程账本
（与 summary 同一套 `(iter, wver)` + `games` 单调规则，重投幂等）。

**被否决**：把分析列塞进逐局白名单（z5 一整轮 +1.02MB；3000 行体 6.96MB 顶 8MB 上限）；
把聚合塞进 `eval_summary`（summary 缺行时就没有载体）。

**验收**：`tests/remote/test_eval_agg.py`（口径 / 顺序无关 / 分组 / 随体发送 / 单调合并）+
`tests/remote/test_offline_eval_cloud.py`（700 逐局 + 1 聚合）。

---

## §133 云机评估行回传的上界：整轮放行 + 按关分层（2026-11-03）

**现场**：z5-safe-base 35 关 × 20 seed = 700 局/点，实时体只带 400 行（21–22 关），尾段关在
活体上不可见。复核 `tmp/z5-safe-base/eval_log.jsonl`：400 行里 stage 切换 297–320 次、每关
2–20 条，缺失集合逐轮不同（it120 缺 14 关、it175 缺 13 关）——`eval_log.jsonl` 是**并发完成
顺序**追加，`rows[:400]` 保留的是「谁先跑完」，不是「前 20 关」；同一策略重跑会得到不同子集。

**主胜率没有受损**：`eval_summary` 不占上界，z5 每点都是 700 局全量；控制台 `readEvalSummaries`
读它。受影响的是逐局弹窗（`readEvalGames` 按行重算胜率）与按关闭读。400 行子集胜率
36.5% / 43.75% / 42.0%（it120/130/175）方向会翻，不是稳定高估。

**决定**（`DECISIONS.md` §2026-11-03-goalnn-eval-rows-stratified）：

* `deliver_wire.EVAL_ROWS_HARD = 3000` 是唯一硬上界（投影后 ~1.7MB/3000 行，加权重/动量
  ~2.6MB；已高于 2026-10-22 的 1.24MB，坏链路靠降级档兜）；`deliver_outbox` / `offline_deliver`
  不再各存一份 400。
* `deliver_parts.eval_rows_cap(n_rows)`：`max(400, min(n_rows, 3000))` ⇒ **完整一轮不裁**
  （z5 的 700 条原样发出），只有 > 3000 行才裁。
* `deliver_parts.select_eval_rows`：同键 `(iter, wver, stage, seed)` 取最后一条 → 按 `(stage, seed)` 全序 →
  `divmod(cap, 关数)` 分层（前 rem 关各多一条）；`cap < 关数` 时只覆盖 stage 最小的前 cap 关。
  同一份账本永远得到同一份投影（重复投递的投影必须稳定，否则逐局表会抖）。
* 日志行改成「评估行 N 条 > 单轮上界 cap —— 按关分层取 M 条（覆盖 K 关…）」。

**被否决**：只把 400 改成 800（下个 50 关课再撞）；`cap = n_stages * per_stage`
（≈len(rows) = 永不裁剪）；随机抽（重复投递的投影会漂）。

**验收**：`tests/remote/test_eval_row_selection.py`（整轮放行 / 恰好 3000 / 打乱同投影 /
cap < 关数 / 同键最后 / outbox 单源）+ `tests/remote/test_offline_eval_cloud.py`（700 不裁、
3200→3000 仍覆盖 40 关）。真机需**重导任务包**（云机跑代码快照）。

---

## §132 单段运输没有告警 + 缓存探针「失败即重传」：链路退化被静默放大（2026-10-30 真机）

**背景**：同一晚 `z2-r5g2` it43–46 的墙钟从 ~80s 涨到 306–408s，而节点自报 `grad_sec` 一直是
35.3–37.9s、`unpack_sec` ~0.95s、rollout 21–25s ⇒ **慢的全是运输**。两处让这件事既看不见、
又自我加重。

**① 看不见：`_dispatch` / `_await_result` 只记流水，不判快慢。**
一段 151.9s 的 2.2MB 上传只出现在 `已推送 kaggleC（… 上传 151.884s attempts=2）` 这条**正常记账行**
的括号里；取结果腿更彻底——`result-ready` 21:56:24 就到了，结果 22:00:18 才入账，中间 234s
（≈6×[30s 单请求超时+10s 轮询]）**一行日志都没有**。训练侧唯一的症状是「变慢」，于是排查
先怀疑算力/课程/调度，绕一圈才回到隧道。

修法（`remote/push_dispatch.py`）：两条腿各加一个**单段阈值**（`common/protocol.py`
`PUSH_SLOW_UPLOAD_SEC=30` / `PUSH_SLOW_RESULT_SEC=60`，正常档 3–6s / 5–15s，留 5×/4× 余量防 LAN 抖动误报）：

* `_warn_slow_upload()`：`★ <jid> -> <wid> 上传 45s / 2.17MB（48KB/s）超 30s —— 是链路退化，不是算力`；
* `_warn_slow_result()`：参照点优先用 `result-ready` 时刻（`_ready_at`，**纯运输**），没有 ready
  信号才退回「推送完成」（含算力，行里写明口径）；超 60s 打一行 ★。

两行都是 best-effort，不参与任何控制流；判据只看运输，所以它把「链路」和「算力」当场分开。

**② 自我加重：缓存探针失败 = 判 miss = 重传 2.7MB。**
`push_client.code_cached_on_node / blob_cached_on_node / ts_code_cached_on_node` 旧语义是
「查询失败 → False（保守上传）」，超时 15s。慢链路上探针**必然**超时 ⇒ 每轮多传 `code.zip`
1.69MB + `opt` 1MB ⇒ 链路更慢 ⇒ 下次更必然超时。真机账：it45 起 `up_bytes` 3.2MB→5.0MB、
每轮 `code 上传=是`，而 `code_sha256` 全程是 `2f538c061ac7…`（**代码没变**，纯粹探针超时）。

修法：新增 `_cached_or_last_hit()` —— 探针返回 `bool | None`（`None` = 问不到 ≠ 没有），
失败时沿用「**这台节点 + 这个 sha 上次探到命中**」的记忆（`_CACHE_HITS`，cap 512 整片清），
从没命中过仍按 miss（保守上传不变）。安全性靠 428 兜底：节点真丢了缓存会 428 拒收，
`submit_job` 当场补字节并 `forget_cache_hit()` 让记忆翻面 —— 漏传退化成一次可重试往返，
不是静默失败。**明确的 miss（`False`）永远覆盖记忆**，不会粘住。

**读数口径**（下次判「是链路还是算力」只看这三行）：
`ppo_sec - ppo_cloud_sec` = 运输+排队；`wire.up_sec` = 上传单段；hub 日志的
`结果已回灌（Ns）` = 推送→入账全长（含算力）。三者一起看，别再拿 `ppo_sec` 当算力。

---

## §131 推送避让名单没有 TTL：单 worker 机群上一份 job 永久停摆（94 分钟，2026-10-30 真机）

**现场**：`z2-r5g2` 与 `z2-r5g2lr` 并行（同 hub、同 runId、同起点 `z2-r5guard.it500`）。前者一路跑到
it45，后者**停在 it15** 正好 94 分钟：`training_log.jsonl` 最后一行是 `job_pending it15`，
trainer 每 2 分钟喊一句 `job 25d7f6cbdc534dde 等待认领中（state=pending，已等 3750s；hub 在线 worker = 0）`。
trainer 进程活着（CPU 852s），job 目录 `payload.tar.xz`/`manifest.json`/`blob.init`/`blob.opt` 齐全。

**排查路径（三跳，每跳都推翻一个直觉）**：

| 直觉 | 读数 | 结论 |
|---|---|---|
| 「没有 worker 在线」 | `/jobs/peek` 实测**返回**这份 job（`mode=exclusive`、`priority=highest`）；`/jobs/{id}/status` = `pending` | hub 侧正常挂牌，不是 store/账本问题 |
| 「worker 不够，去起一台」 | `/admin/queue` 的 `active_workers=0`，但同一时刻另一门课的 job 正被 `push:kaggleC` 跑 | `active_workers` 是 **pull 登记表**（peek 喂的），push 节点从不 peek ⇒ 恒 0，**这一行是误导** |
| 「worker 挂了」 | `/admin/push-workers`：`kaggleC online=true busy=false`，`done=29 pushed_ok=30` | 机器好着，是**派发器不肯给它** |

决定性的一行就在那里：`"avoid": {"25d7f6cbdc534dde": ["kaggleC"]}`。

**时间线**：20:55:02 发布 it15 → hub claim 给**唯一**的 gpu_push 节点 kaggleC（当时它的
trycloudflare URL 还是 `genres-shirt-geneva-llp`）→ 上传卡住（trainer 看到 `state=leased`，
租约 177.8s→57.3s 倒数）→ 期间节点换 tunnel（→ `alarm-nat-dig-biggest`）→ 21:05:15/21/28
三次推送全部瞬时失败（`TimeoutError` / `HTTP 530`）→ `_requeue(avoid_worker=True)` 写下
`_avoid[jid] = {"kaggleC"}` → **之后 hub 日志对这个 jid 一行都没有**（每拍 10s，静默 `continue`）。

**根因**：`remote/push_dispatch.py` 的 `_avoid` 是 `dict[str, set[str]]`——只有 `_requeue` 一个写点、
**零清理点**、无时间戳。`pick_push_worker` 的四道闸里「不在避让名单」是**永久**的，而 gpu_push 池
只有一台机器（kaggleO 在控制台停用）⇒ 一次隧道抖动把「这份 jid」和**唯一**那台绑死。
`common/protocol.PUSH_COOLDOWN_SEC = 600` 的注释写的就是这件事（「冷却期内不再给它派同一份 job，
过期自动解禁，**不永久拉黑**」），但它当时**全仓无读者**——离线派发器实现了同名冷却
（`hub/offline_push.py` 的 `_cooldown: dict[str, tuple[float, float]]`），GPU 腿是漏项。
r5g2 之所以没事：每轮都是**新 jid**，新 jid 没有避让记录——这个 bug 只在「job 恒定 + 池只有一台」时现形。

**修法**（先红后绿，`tests/remote/test_hub_push_dispatch.py::test_single_worker_cooldown_expires_and_job_is_retried`）：

1. `_avoid` 改 `dict[str, dict[str, float]]`（jid → {wid: 解禁时刻}），`cooldown_sec` 走构造参数
   （缺省 `PUSH_COOLDOWN_SEC`）；`_live_avoid_locked()` 惰性过期并**就地收敛**字典，`_snapshot()` 与
   `state()` 同源经过它 ⇒ 读面不会一直挂着一个假的避让。
2. 因避让而没推出去时打一行（每份 job 节流 60s）：「避让 X 冷却中（剩 Ns），池里没有其它可派机器」
   ——事故现场最难的不是修，是**一小时里日志零行**，只能靠 `/admin/push-workers` 反推。
3. 用例用**假钟**（`now_fn`）推进冷却窗，不跟墙钟/机器负载赛跑；顺带钉住「冷却窗内不得重推」
   （否则一次抖动会变成 10s 一拍的热循环）与「过期后读面清空」。

**为什么不是「池里没别的机器就不避让」**：那会把上面的热循环风险引进来（节点真坏时每拍重推
几十 MB）。冷却到期自动重试是**有界**的：单 worker 机群最多停 10 分钟，而永久停摆是无穷大。
同型判据在 pull 侧已有（`may_avoid_stale_holder`：机群只剩一个活跃 worker 时不避让），两条腿
不必强求同一形状——那边避让的代价是「等一份必然落空的结果」，这边是「重传一份 2MB payload」。

**排障口径（下次直接照这四行读）**：`/admin/push-workers` 看 `registry.workers` 的
`online/busy/queued` + `dispatcher.avoid`；`/admin/queue` 的 `active_workers` **不是** push 在线数；
训练侧的「hub 在线 worker = 0」只说明「没人 peek」；hub 日志 `[hub-server push]` 前缀是推送腿的唯一实录。

---

## §130 push 节点的注册 HTTP 必须走 **tailnet 代理那条 opener**（2026-10-28 真机）

**现场**：`battle.tailscale.ipynb`（Colab，`mode=rl/push`，userspace Tailscale）连同一个 hub
（tailnet 上的 `http://100.124.208.62:8787`）——`GET /code` 成功（1.58MB / 4.2s），而
`POST /admin/nodes/register` **一路 `URLError: timed out`**，最后退化成「每次会话手工粘 `nodes[]`」。

**根因**：同一 hub 的两条 HTTP 走了两条 opener。

| 请求 | 走哪条 | 结果 |
|---|---|---|
| `/code`（下载代码） | `remote/notebook_boot._build_opener` —— 显式 `ProxyHandler(http://localhost:1055)` | 通 |
| `/admin/nodes/register` · `/admin/nodes/unregister` | `Registry` 的**缺省** `urllib.request.urlopen`（`remote/notebook_runtime.py:629` 没传 `urlopen=`） | 超时 |

userspace 引导把 tailnet 出站压在 `localhost:1055`，而 **Colab 上 `urlopen()` 不读 `HTTP_PROXY`**
（2026-09-16 实测，`_hub_open` 的 docstring 就是这条；默认 opener 即便带 `ProxyHandler` 也不等同于
「本机推荐的那个代理」）⇒ 注册请求裸连 tailnet IP ⇒ 必超时。`/code` 之所以能下下来，只因为它那条
路手工挂了代理——**`/code` 下得下来 ≠ 网络通了**，只说明那一条路对了；另一条在同一时刻是死的。

**修法**：`notebook_runtime._push_registry` 显式传 `urlopen=_hub_open`（与 `run_pull_worker` 的
`/ping`、下载同一份实现）。`_hub_open` 在**没有代理变量时逐字节回落** `urllib.request.urlopen`
⇒ cloudflared 盘 / 本机 / 非 tailnet 部署行为不变，只有「确有代理」这一档才切过去。

**纪律**：同一 hub 上的所有 HTTP 必须**共用一条 opener**。判据不再是「能不能连上」，而是
「这条 HTTP 走的是不是那一条 opener」——下游 errno（`timed out`）区分不出「没走代理」与「hub 挂了」。

守卫：`tests/remote/test_notebook_runtime.py::test_push_registry_register_goes_through_proxy_aware_opener`
（把 `urllib.request.urlopen` 换成计数器 + `ProxyHandler` 换成 spy ⇒ 旧实现必红：`default_urlopen`
计数 > 0）。

**顺带钉住的口径（为什么 tailscale 盘 push 仍要装 cloudflared）**：push 的方向是 **hub → 云机入站**，
而 userspace Tailscale **只有出站**（无 TUN，本地 8790 不暴露到 tailnet）⇒ Tailscale 负责「拉代码」，
cloudflared quick tunnel 负责「给 hub 一个能推进来的 URL」，两者互补不是冗余。真正免 cloudflared 的
push 只在 `notebook_boot._push`（push-first，`node url = http://<TS_IP>:8790`）且 **kernel 模式 +
hub_url 为空**——Colab 上 kernel 模式恒 `rc=1`（无 TUN 权限），这条路等于不存在。

## §129 进度**日志行**按 25% 一桶节流：发报不节流，日志才节流（2026-10-27 用户口径）

**用户口径**：「自主云机的 log 要精简要节制」。触发场景：一轮 46 局、采集按**逐局**调度
（→ `docs/nn/runtime-opt.md` §38）⇒ 每条结算都是一条 `进度 第197轮 采集局：9/46 局`，而
云机 pull 腿 + push 腿 + hub 三条通道各打一份 ⇒ 网页日志面板被同一件事的碎行塞满。

**修法**：`common/progress_text.should_log_progress(prev, kind=…, it=…, done=…, total=…)`
（纯函数）作为**三条腿共用的一份判据**，只吞日志行、不碰发报：

| 情形 | 打不开 |
|---|---|
| 第一句（`prev is None`） | 打 |
| 换阶段 / 换轮（`kind` 或 `it` 变） | 打（新的一段开跑必须立刻可见） |
| `retry` | **恒打**（问题面，不许被节流吃掉） |
| 完成那一句（`done >= total`） | 打 |
| 跨过 `LOG_PERCENT_STEP = 25` 的百分比桶 | 打（46 局一轮 ⇒ 最多 4 句） |

⚠ **`total` 不进「换阶段」判据**：逐局流式档的 `total` 每派一局 +1（= 已派发局数），拿它作
变化键就等于每局打一行——那正是要治的形态。`total` 只参与百分比桶。

**落点（三条腿同一份）**：`remote/offline_boot.install_progress_pinger` 的 `_ping`（pull 腿；
走 `_should_log_progress` 的**延迟 import + 兑底**，因为该文件是 standalone 引导，`common/` 要到
`code.zip` 解开后才在 `sys.path` 上——裸 import 会让「永不抛」的打点在第一拍就炸）·
`remote/offline_push.run_push`（push 腿 supervisor，看 face 的 `/progress`）·
`hub/offline_push.OfflinePushDispatcher._on_progress`（hub 通道）。**发报一律照旧**：
`remote/worker.py` 的 `progress_hook.report` 仍每结算一局报一次（hold 活性），hub 的
`progress_offline` 仍每条都发。

守卫：`tests/common/test_progress_text.py`（节流判据的纯函数用例：首句/换轮/retry/完成/桶边界/
`total` 不进键）。

## §128 进度行说人话 + 停掉刷屏（2026-10-25 用户口径）

**用户两句原话**：「这一段 log 毫无信息量，而且还不停刷屏！！！」「log 要写清楚：它在干什么
（rollout? ppo? eval?）？进度如何？有什么问题吗？」

**旧长什么样**（真机实录）：

```
[22:47:46] 进度 seq=3 iter it0 1/17
[22:47:46] 任务状态: phase=running course=y34-hitfix busy=True wait=75s
[22:48:01] 任务状态: phase=running course=y34-hitfix busy=True wait=90s   ← 同一个状态又一遍
```

三个毛病：① `seq` 被当成轮号读过、`iter it0` 被当成「在处理第 0 轮」（实际在 it102）；② 每 15s
一行**不变**的状态行；③ PPO 与评估两段**一个进度事件都没有**，看起来「一直停在采集局」。

**现在长这样**（`common/progress_text.py` 是唯一实现，hub 日志与云机 supervisor 共用）：

| 事件 | 新行 |
|---|---|
| 轮首 | `进度[第2条] 第102轮 本轮开始` |
| 采集 | `进度[第3条] 第102轮 采集局：6/17 局` |
| PPO 起 | `进度[第N条] 第102轮 训练 PPO：共 4 遍` |
| 评估提交 | `进度[第N+1条] 第102轮 评估：共 8 局` |
| 重试 | `进度[第N+2条] 第102轮 ⚠ 重试（第 2 次）` |
| 状态变化 | `任务状态: phase=running course=y34-hitfix busy=True`（**只在变化时**，180s 兜底一次「还活着」） |
| **一个 it 回传完毕** | `y34-hitfix: it102 本轮回传完毕（权重+统计 已入账；rev=3）——云机那边这一轮可以清了` |

**打日志的总口径（用户 2026-10-25 两次拍板）**：「**有进展写一行，没进展就三分钟写一行表示自己还活着**」。
具体就是：进度行内容有变才打（`进度[…]`）；状态行 `(phase/course/busy/rc)` 有变才打，
另有 `STATUS_HEARTBEAT_SEC = 180s` 兜底；一个 it 的产物被 hub 收妥（权重 + 统计两件都入账）时
打一行 `… 本轮回传完毕 …`，**每轮只一次**（`ROUND_BACKFILL_NOTE`，测试按它计数）。
⚠ 别把它与进度行的 `round-done` 混为一谈：后者是**云机跑完那一轮**的时刻，前者是 **hub 收妥**
的时刻，中间隔着整段回传。

* `seq` 仍在，但只是**第几条消息**（`progress.json` 的单调游标，hub 用 `?since=N` 拉增量）——
  它不再裸着给人看；跳号是 supervisor 15s 采样造成的。
* PPO 事件在 `remote/train_core.py` 的 `on_ppo_start` 同一处报（**不按 epoch 逐条**：那要动
  `ppo_update` 的 `on_epoch_done` 契约，`tests/hub/test_priority_schedule.py:700` 源码钉死）；
  评估事件在 `plan_run._maybe_cloud_eval` 提交成功之后报。
* 新增的两个事件 `ppo` / `eval` 在**没有注册打点层的场合**（本机训练）是零副作用的 dict 查找。

**同一条规则也修了控制台的假警报**（`§2026-10-25-offline-stall-age-zero-false-alarm`）：
`接管卡住 … 0 分钟 没有新进度` 里的「0 分钟」不是「静默 0 分钟」，是「**时长未知**」
（`offline_stalled` 在从没有过产物/导包意向时把 `age_sec` 写成 0）。现在改成按接管那一刻算，
控制台再兜一层：`ageSec <= 0` ⇒ 显示「（未知）」而**不是**「0 分钟」。

## §127 首派时两处「看着像很慢 / 看着像跑错轮」：导包等待套用了失败冷却 + `iter` 打点不带轮号（2026-10-24 真机）

**① 注册成功 → 受理隔了 2 分 30 秒。** 现场（`tmp/hub-server.out`，本机时间）：

```
23:09:25  y34-hitfix: 缺包 ⇒ 请控制台导包（triggered）
23:11:32  提议 y34-hitfix -> push:colab-o        ← 127s 后
23:11:49  云机已受理（地板 it102）→ 接管成立
```

根因：`_pack_for` 触发导包之后调的是 `self._cool(course)` —— 那是**失败**用的窗（`cooldown_sec`
= 120s），而导包本身在 ~2 分钟内就完成了，剩下的是白等。改法：导包在途（清单的 `pending_export`
在窗内）⇒ **不重触发、也不冷却**，包一落地下一拍就走 `pack.is_file()` 分支派单；短窗
`PACK_EXPORT_WAIT_SEC`(20s) 只留作「这次触发没递出去」的兜底。冷却因此支持自定义窗
（`_cool(key, now, sec=)`）。

**② `iter it0 2/17` 不是「在处理 it0」。** `worker/iter_rollout.py` 的轮内打点原样
`progress_hook.report("iter", done=…, total=…)` —— **没传 `it`** ⇒ `it` 缺省 0。而 `seg-start`
/ `round-start` / `round-done` 都带 `it`（`plan_run.py:741/774/778`），所以只有 `iter` 那一类
显示成 `it0`（真机：`y34-hitfix` 在 it102，进度行一直 `iter it0 2/17`）。改法：`run_iter_rollout`
加 `it` 参数（只用于打点标签，不参与任何判据），`remote/worker.py` 与补差批
`worker/iter_topup.py` 都把它传下去（用例：`test_ctx_is_forwarded_to_every_batch` 补断言每批 `it`）。

**③ `进度 seq=N` 是什么**：`<outbox>/progress.json` 的**单调递增序号**（`install_local_progress_sink`，
跨进程重启续上），hub 用 `?since=N` 拉增量 —— 它是**事件游标**，不是轮号。日志里看到的跳号
（0,2,4,5,6,8,…）是 supervisor 每 15s 采样一次的结果，中间的事件被采样跳过了。
⚠ `seq=0 it0 0/0` 这一行是**默认读数**：`PushFaceState.progress()` 在进度文件还不存在时返回
`{"seq":0, "it":0}`，那不是「在处理 it0」。

## §126 接管的五条口径：包就绪 ≠ 接管 / 一次一门 / 断线照跑 / 提议后过期就重导 / 停用即释放（2026-10-24 用户指令）

前四条都是**接管语义**的收紧，第五条是**退出语义**；落点全在 hub 侧（dispatcher + pump），worker
侧一行没改（它的 409 busy 与 stop 文件已经是所需的两道闸）。文件：`hub/offline_push.py`（调度拍 +
pump）· `hub/offline_pack_fresh.py`（接管前的新鲜度判据，纯函数；LOC 预算拆分）·
`hub/offline_push_workers.py`（登记表 + 协议门；同批拆出，DAG 账本 L3/L4）。

| # | 口径 | 落点 | 判据 |
|---|---|---|---|
| 1 | **包就绪 ≠ 接管**：云机应答受理（202）之后才 claim | `_dispatch`（不 claim）→ `_pump`（202 后 `_claim`） | `claim_offline` 被调用的那一刻 `worker.task` 已存在、`hold_of(course)` 仍为空 |
| 2 | **一次一门**：一台云机同时只接一门 | `_dispatch` 的 `of_worker()` + `break`；worker 侧 409 busy | 第一门在途时第二门连 assignment 都没有 |
| 3 | **断线照跑**：hub 掉线不影响训练；回来后逐轮补传 | 训练在子进程 + `LocalOutboxDeliverer` 只写本地；pump 续拉 | 收线后 worker 又写两轮 → 新 dispatcher 把 it2/it3 补进 hub |
| 4 | **提议后过期就重导**：导包结束到接管之间本机又跑完一轮 ⇒ 不接管 | `_still_fresh()`（claim 前活清单复核） | 卡住 202 的窗口里换掉课程 `weights.json` ⇒ 无 hold、有导包、worker 收到 stop |
| 5 | **停用即释放**：控制台停用这台自主云机 ⇒ 停止拉结果 + 释放抢占的课程 | `_pump_loop` 每拍的 `_worker_registered()` | 写 `enabled:false` + 热重载后：assignment 消失、hold 清空、**没有** stop 文件、课程回到 `claimable` |

**为什么第 1 条必须改顺序**：旧顺序 `claim → 上传` 让 hold 早于云机受理。上传失败/云机拒收（413
容量、409 busy）时租约已经挂在身上 —— 控制台显示「已被接管」，而云机连包都没收到；更糟的是
`_drop` 之后还会 `release` 一次并不属于自己的租约窗口。现在：提议只写 `phase=dispatching` 的
assignment（不写 hold），受理后才 claim；**claim 不到**（被别人抢走/停课/worker busy）⇒ 撤单
（`cancel` 写 stop 文件）**但 `free_worker=False`** —— 云机的子进程可能已经在跑，`ack(result=True)`
会在它脚下删掉 outbox。

**第 3 条不需要新代码，但需要说清「为什么」**：训练子进程（`remote.offline_push_task`）走
`run_one_course(push_mode=True)`，那条路上**一个 hub 调用都没有**（`offline_boot.py:1710` 起）；
产物由 `LocalOutboxDeliverer` 写 outbox，只增不减；删除只发生在 hub 的 `ack`（按 rev）。所以
hub 不在 = 只是没人来收，训练与写盘完全不受影响。hub 回来后 `_resume_pumps` 用同一份 assignment
重新 claim 并接着拉（`cursor_it` 只进不退，`revs` 保证不重传已入账的版本）。
⚠ 唯一的容量边界在 **收新单** 那一侧（`OFFLINE_PUSH_OUTBOX_MAX_BYTES`，413）：满了就不接下一门，
当前这门的训练照旧。

**第 4 条的两条判据都取 hub 的活清单**（不做本地推断）：`stale_reason` 非空（包的 `init_weights`
≠ 课程**当前**活动权重，`task_pack_stale_reason`）或包文件 sha 与提议时不同（中途被重导过）。
命中 ⇒ 打一行、`trigger_pack_export` 立刻请控制台重导、撤单 + 冷却，下一拍用**新包**重新提议。

**为什么第 5 条不是「cancel 掉那一单」**：停用是「这台机器不再被使用」，不是「这一单作废」。云机的
训练子进程可能还在跑，它的 outbox 是**证据**（与「租约被别人拿走」那条腿同一条规矩：
`cancel=False, free_worker=False`）—— 替它删掉未入账的轮，等于把一个还在跑的训练变成孤儿。
所以停用只做两件：**不再请求**（pump 退出线程）+ **释放 hold**（`release_offline` ⇒ 课程回到池子，
`claimable=true` 给别人/给下一台）。⚠ 唯一遗留：那台机器上未 ack 的 outbox 会留在它自己的磁盘
（按 `task_id` 分目录），等它自己收摊或被回收。

**判据只看「在不在登记表」，不看 `online`**（`_worker_registered`）：隧道抖一下（`online=False`）
绝不能释放课程 —— 那正是第 3 条要保住的情形。停用/移除会让节点从 `snapshot()` 里**彻底消失**
（`push_worker_from_node` 要求 `enabled`），两者因此可区分。

**用例**：`tests/hub/test_offline_push_dispatch.py` 五条 —— `test_takeover_happens_only_after_the_
cloud_machine_accepts` · `test_one_course_at_a_time_per_cloud_machine` · `test_training_keeps_going_
while_the_hub_is_away_then_backfills` · `test_a_pack_that_goes_stale_before_takeover_is_re_exported`
· `test_disabling_the_node_stops_pulling_and_releases_the_course`（窗口用 `_GatedClient` 卡住
「已受理、未记账」那一刻，不靠 sleep 抢时序）。

## §125 离线 push 真机首测的三处断点：hub 从不挂 `--offline-push`、注册成功的 15s 静默、push 节点进采样表（2026-10-24 · `plan/push-mode-notebooks.plan.md` 真机验收 · 决策 `DECISIONS.md` §2026-10-24-push-mode-real-machine）

**现场（Colab；notebook 日志是 UTC，本机 21:40）**：

| 时刻 | 事实 | 出处 |
|---|---|---|
| 13:40:21 | quick tunnel URL 到手 | notebook 日志 |
| 13:40:23 | 注册 **422**「节点 ping 不通」 | notebook 日志（hub 的 ping 门） |
| **13:40:38** | 注册**其实成功了**（重试第二拍） | `tmp/hub-server.out`：`节点登记 id=offline-colab … action=updated（上轮干净收工 ⇒ 恢复 enabled=true）` |
| 13:40:40 | worker 自己 `unregister`（操作员把 cell 掐了） | 同上：`节点收工 id=offline-colab` |
| 之后 | **零派发**，`/admin/offline-push-workers` 不存在 | hub 进程 argv 无 `--offline-push` |

**断点 1（阻塞整条腿）**：`dashboard/src/stack/specs.ts::hubServerSpec()` **从不追加 `--offline-push`**，
而 `hub/boot.py:391` 只在 `args.offline_push` 为真时才构造 `OfflinePushDispatcher`。控制台是唯一
许可的启动入口（AGENTS §5），所以这条腿在现场**不可能**派单——注册 200 只是把节点写进 `nodes[]`，
`enabled=true`、能力键也对，但没有派发器读它。W5 交付的 `--offline-push` 当时只存在于手工命令行。

> **二次现场（同日 22:13，`colab-o`）**：worker 侧已修好（`★ 注册成功` → `★ 已自动注册` 都在），
> 仍然零派单——因为 hub 是**旧控制台进程**拉起来的：`dashboard/src/stack/specs.ts` 改于 21:51，
> 而控制台 bun 进程启动于 12:18 ⇒ 它按**旧代码**拼 argv（`-m hub.server … --discover`，无旗标）。
> ⇒ **改 `dashboard/src/**` 之后，光重启 hub 不够：控制台自己也要重启**（它才是拼 argv 的那一方）。
> 这条「重启了却没生效」现在两侧都有读数：hub 启动时**两态都打印**（`离线 push 派发已启用` /
> `离线 push 派发**未挂载**（启动参数无 --offline-push）`），worker 注册成功后再探一次
> `/admin/offline-push-workers`（404/409 ⇒ 一行「注册成功也不会收到派单 + 该怎么重启」）。

* 修：`--offline-push` **恒带**（无开关）；`--push-config` 也从「仅 `hub_push`」改成**恒带**——
  两条腿共用同一份 `rl-config.json` 登记表，别再让离线腿吃模块路径推导出来的隐式缺省。
* 为什么不需要开关：没有 `offline_push` 节点时 `eligible()` 为空 ⇒ 调度拍直接返回（10s 一拍空转）；
  而「`nodes[]` 里有这台节点」本身就是操作员要派单的意图（节点是它自己注册进来的）。

**断点 2（观察面骗人）**：`Registry.ensure()` 在**失败后转成功**的那一拍**一行日志都不打**（只有启动
那条横幅会说话），而 422 的横幅写的是「自动注册未生效（hub 不可达/未配置）」——真实现场是 hub
**收到了**请求、只是它的 3s 探活门打不通刚起来的隧道（quick tunnel 的 URL 在边缘注册完成前就写进
cloudflared 日志，见 §7）。操作员据此判定"失败"，在成功前 2s 掐了会话。

* 修：`remote/push_register.py::register_or_warn()` 成为**唯一一份**首拍注册（GPU / 离线两腿共用，
  各自只差 `reg.kind`）：**422 时**给 45s 就绪窗口就地快重试（窗口外按 `last_status` 说人话：
  「hub 打不通你的隧道，不是 HUB_TOKEN」）；**连不上 hub / 5xx** 立刻给手工片段（就地等没有信息增益，
  交给主循环的 2s→5s→… 退避梯子）；`auth`（401/403）直接放弃。
* `Registry.ensure()` 增 `last_status`；失败后转成功（或换名重注册）由它自己打一行
  `★ 注册成功 id=… caps=…`。首次即成功仍静默（启动横幅负责，同一件事不说两遍）。

**断点 3（口径污染）**：自动注册把离线节点写进 `nodes[]` 之后，rollout 与 eval 的节点门每轮都去
ping 它一次（push 节点的探活面是 `GET /ping`，**没有** `/v1/ping`），现场日志：
`[dist] node offline-colab: ping failed — excluded this round` / `[eval] node offline-colab: ping 失败/超时`。

* 修：`common/protocol.sampler_nodes()`（能力键 ⇒ 剔），`trainer/dispatch.py`（rollout 节点门）与
  `trainer/eval_dispatch.py`（评估节点门）改用它。与 `push_worker_from_node()` 相反相成。

**派单还差什么（2026-10-24 22:16 实测活 hub 的 `/offline/tasks?worker=push:colab-o`）**：三门课
`y34-{trim,hitfix,loot0}` 都是 `claimable=true` 但 `state=no_pack`（`pending_export={}`）⇒ 即使派发器
挂上，`_pack_for` 也只会先打「缺包 ⇒ 请控制台导包」并请控制台导一次包（`auto_handoff_decision` 三
门实测都是 `trigger`）。⚠ 同时这三门课都 claimable ⇒ 一旦包就绪，派发器会**接管**它们（`claim_offline`
= hold，协作派发被 hold 闸压住）；不想被接管的课要先停掉，只留要上云的那一门。

**没做/未验证（不写成已做）**：重启 hub 后是否真能跑起来仍取决于业务侧——目标课程要 `claimable`、
任务包要新鲜（`_pack_for` 缺包只会打印「请控制台导包」）；本机旁证要等真机重启 hub 后的
`/admin/offline-push-workers` 与 `[hub-server offline-push]` 日志。

## §124 补传两档 + 漏轮统计：`every`/`anchors`、`?parts=metrics`、统计行身份（2026-10-24 · `plan/offline-deliver-full-and-gaps.plan.md` · 决策 `DECISIONS.md` §2026-10-24-goalnn-offline-deliver-two-modes）

**两档，不是三档**。`anchor-full-rounds` 把形态定在写盘时（锚点轮整份、其余 delta），投递侧
不再有「每轮整份 / 每轮 delta」可选——`full`/`bulk` 发的是同一批字节，已退场。现在只剩：

| 档 | 每轮线上（均值） | 需求（15 s/轮） | 绝对下限（×4/3） |
|---|---|---|---|
| `every` | 405 KB（1/5 锚点 900 KB + 4/5 非锚点 282 KB） | 27 KB/s | 36 000 B/s |
| `anchors` | 203 KB（1/5 锚点 + 每轮统计 ~24 KB） | 13.5 KB/s | 19 000 B/s |

* **断连是独立一维**：60 s 内 ≥3 次（建连失败/传输中断/超时/5xx）⇒ `anchors`，与带宽无关；
  **窗口按当前时间过期**（旧实现只在「下一次失败」时裁剪 ⇒ 恢复后永久卡 `anchors`）。
* **轮周期**取最近 5 轮 `row.wall_sec` 的中位数（冷启动 15 s），`status()` 出 `round_period` /
  `need_bps`；`_log_diag` 每拍带 `mode`/`avail`/`backlog`/`eta`。
* **积压不设上限**：`_push_backlog` 的继续判据是 `pending()`（不是锚点），`every` 档一次
  `_push_backlog` 能越过 `sync_cap` 把积压推空。

**`?parts=metrics`（只带统计）**

* 客户端：`_sync` 在「权重 todo 为空」时**仍要尝试**统计批（抖动期最常见的形状就是锚点已发完、
  非锚点轮还欠着）；每批 ≤100 轮 / ≤200 KB（`perGame` 保留，实际约 4–8 轮/批）。
* hub：`store_offline_metrics` 只写 `<run>/metrics.jsonl` + 课程 `training_log.jsonl`，
  **不创建 `it-N/`**；幂等按 `(it, weights_fp)`；未知 parts 返回 400。
* **统计行的身份**：课程账本里写 `parts="metrics"` + `weights_landed=false`；
  `_ledger_has_newer_iter` 必须忽略它，否则统计跑在权重前面时活动权重指针永久冻结。
* **统计欠账**：权重体已送达但体里没有 row（指纹不符）⇒ 记进 `delivered.json.metrics_owed`，
  不能因为 `pending()` 不再列它就把统计静默丢；统计批成功才销账。

**用例**：`tests/remote/test_deliver_mode.py`（两档/断连过期/锚点饿死/积压越过 sync_cap/无 row
  不销账）· `tests/hub/test_offline_metrics.py`（落点/幂等/`weights_landed=false` 不冻结指针/
  未知 parts 400）。真机 `tc` 的 D9/D10 仍未跑（本机无限速环境）。

## §123 离线 push 的 W6 收口：worker 重启恢复 + 控制台读面（2026-10-24 · `plan/push-mode-notebooks.plan.md` §8-W6 · 决策 `DECISIONS.md` §2026-10-23-push-mode-notebooks）

W6 的三件（重启恢复同一单、控制台行、读面脱敏）落地。**协议形状一条没改**；真机 D1–D9
仍未做（只有 loopback 与注入替身）。

**① worker 重启恢复同一单**（`remote/offline_push_face.py::PushFaceState._restore_task`）

- `tasks/<id>/` 跨进程活着：启动时从**最新**的 `task.json` 恢复 `task` / `phase`——
  `final_ready` 未 ack ⇒ `done`；有 `stop` ⇒ `cancelled`；其余 ⇒ `failed`（**不重起子进程**：
  续跑由 hub 带锚点重新派单）。只认最新目录：更老的未收尾目录是历史孤儿，拿它恢复会把
  worker 永久钉死在 busy。
- 重复投递一律 202 duplicate（不再走「先删同 id 目录」把未 ack 的 outbox 一起删掉）；
  **已 ack 的同 id 重投 = 新一轮派单**（锚点没前进时 `task_id` 确定性不变）⇒ 真收下重跑。
- `state.json` 新增 `result_acked` 终态（`deliver_outbox.ack_outbox`）：`result=true` = 整单
  已收下（failed/cancelled 没有 final 也走它），与删 body 写在**同一次原子落盘**；
  `_merge_disk_acks` 在另一个写者的整份覆盖里保住它。face 重启据此跳过已收摊的目录，
  不把废弃单复活成 busy。**代价是明确的**：过期不 ack 的单会一直占住 worker 直到 hub 收摊
  （重启不带参也不会解开，只有 hub ack 或清 work 目录）。

**② 控制台读面**（W6-3）

- `/api/state.offlinePush`（`server/api/overview.ts::buildOfflinePushView`）= hub
  `/admin/offline-push-workers` 的投影，与总览**同一份 5s 探测缓存**（零新增网络）；
  `held` 缓存的落盘按探测对象身份去重（同一拍三个读面各调一次 `getHubAdmin`，只写一次盘）。
- 节点页「离线 push」面板（`web/app/panels/OfflinePushPanel.tsx`）：在途 assignment 的
  phase / `cursor_it` / 已入账轮数（`revs` 条目数）/ `conflict`；每台 worker 的在线 / 忙闲 /
  协议门（`proto_ok` 三态）/ `misses`。**只读**：撤销仍走 hub 动作面。
- **挂载三态必须词不同**：`true`（hub 已挂 `--offline-push`）/ `false`（hub 明确答 409/404）/
  `null`（这条端点这一拍没答上 = 未知）。把「不可达」说成「没启用」会让运维查错方向。

**③ 读面脱敏（含复核修掉的一格）**：`hub/admin.py::AdminRoutes._redact_push_state` 滤掉
`key`(authKey) / `lease_token` / `lease`，必须同时认三种形状——登记表 `state()["workers"]` 是
**列表**、派发器 `state()["workers"]` 是**字典**、`inflight[]` 是在途推送的凭据。第一版只认
字典 ⇒ `/admin/push-workers`（GET 与 `reload`）与 `dispatcher.inflight[]` 仍把 authKey 回给
读面；W6 复核补齐，四种形状（列表/字典/inflight/assignment）一起钉。

**测试**：`tests/remote/test_offline_push_face.py` +5（恢复 / 中断判 failed / stop 判 cancelled /
只认最新目录 / 收尾后同 id 可重派）· `tests/remote/test_deliver_outbox.py` +1（没有 final 的
`result_acked` 跨「重启」的整份覆盖仍在）· `tests/remote/test_offline_push_supervisor.py` +1
（子进程侧元数据校验：缺 course / 坏 JSON 都走 `SystemExit`，不进 `run_one_course`）·
`tests/remote/test_hub_push_dispatch.py` +1（GPU 读面不回首段凭据，四种形状）·
`tests/hub/test_offline_push_dispatch.py` +1（`/admin/offline-push-workers` 脱敏 + 未挂载 409）·
`dashboard/tests/web-app-offline-push.test.ts`（解析 + SSR 三态）·
`dashboard/tests/server-api-overview.test.ts`（`buildOfflinePushView`）。

**门禁读数**（Windows 本机）：`nn-python-gate` **5080 passed / 10 skipped / 0 failed**，
ruff + mypy（全树 757 files）**绿** · `bun run check` 2634 pass / 8 skip · `bun run build` 过 ·
`cd dashboard && bun run typecheck && bun run test` 1805 pass。

> 顺手修掉一条**提交级拦截**：`deliver_outbox.py` 直接写 `fcntl.flock` / `fcntl.LOCK_*`，而
> win32 的 typeshed 已经不再给 `fcntl` 这些属性 ⇒ 只要 staged 里有这个文件，pre-commit 的
> mypy 归因就拦（且是平台性旧红，HEAD 上同样红）。改为模块头用 `getattr` 取一次
> （`_FLOCK`/`_LOCK_EX`/`_LOCK_UN`），取不到走 msvcrt 分支：运行时语义不变，跨平台 mypy 两侧都绿。

**仍未做**：真机 D1–D9（Colab/Kaggle 真实链路「自动注册 → 派发 → 拉取」一趟没跑过）。

## §122 离线 push 的实现审查：F1–F12 + P3 收口（2026-10-24 · 复核 W3–W5 · 设计 `plan/push-mode-notebooks.plan.md`）

W3–W5 落地后按「绿着但不工作」的口径把 happy path 之外的边角逐个对账，修掉 12 项 + 3 个 P3
小项。**协议形状一条没改**，改的全是「收摊/重试/落账时谁说了算」。逐条：

**P0（会真丢产物）**

- **F1 收摊前必须等积压拉完**：`_ingest_rounds` 现在返回 `(rec, backlog)`；body 还没拉到、本轮
  5xx/网络失败、hub 打了 `OFFLINE_PUSH_ROUNDS_PER_PASS` 上限，任一成立 ⇒ **不**进
  `_finish_if_ready` / `_settle_terminal`。旧行为：state 说 `final_ready` 就 ack(final) 收摊 ⇒
  worker 删 outbox ⇒ 没拉的轮永久丢失。
- **F2 任务包补 `resume/resume.json`**：`resume_anchor` 的锚点文件与元数据一起进 zip
  （`resume/it-NNN/{weights,opt,row}` + `resume.json`）。`apply_resume_overlay` 的入口判据**就是**
  这个文件，只带目录等于没带；`_write_resume` 剥掉 `_dir` 等内部键（只给 worker 路径可见面）。

**P1（生命周期 / 幂等）**

- **F3 收摊走完整三步**：`cancel`（**task_id 作用域**，防取消下一单的同名课）→ `ack(revs,
  result=…)` → `release` → drop。没答（5xx/网络）⇒ **不丢单**：`phase="settling"` +
  `settle_reason/settle_cancel/settle_free/settle_failed/settle_at`，`SETTLE_RETRY_SEC` 后重放；
  404/409 = 已答，直接关；lease-lost / hub-drain 保住 assignment，只漏 ack。
- **F4/F9/F10 `task_id` 确定性 + 受理幂等**：`sha256(course\0pack_sha\0floor_it)[:16]`（plan 原文）。
  「worker 已受理、hub 还没记账」的窗口里重派 ⇒ `_adopt_existing` 用 `/state` 认领**同一单**
  （同 id / 同课 / 同 pack_sha / 未完成才认）；派发失败进 cooldown，不再每拍重撞上传。
- **F5 每轮统计体单独拉**：`/offline/push/metrics?it=N`。404 = 这轮没有（正常），5xx/网络 = 积压
  （走 F1 的闸）。`oversize` 轮没有 body，但统计照落 —— 它是那轮**唯一**的读数面。普通轮的
  metrics 与已落的 artifact 行按 `(it, weights_fp)` 去重，不会多一行。
- **F6 worker outbox 上限**：接单前量 `tasks/*/outbox` 总量，超 `OFFLINE_PUSH_OUTBOX_MAX_BYTES`
  ⇒ 413（**不删历史单**、拒收后不留半接状态）；正文 `"outbox 已用 …"` 点名上限。
- **F7 `--floor-it` 接线**：`task.json.resume_it` → `push_floor_it` → `build_run_argv` 的
  `--floor-it` → outbox 地板（`it <= floor` 的轮不物化，hub 已有）。只跟 push 的 `--outbox`
  一起出现：HTTP 补传腿（每轮都要发）与 floor 0 都不带。
- **F8 跨进程账本**：训练子进程（`LocalOutboxDeliverer`）与 HTTP 面（`ack_outbox`）会同时改
  同一份 `state.json`。两层闸：进程内按 outbox 的 RLock 注册表 + 跨进程 `.state.lock`
  （flock，Windows 走 msvcrt）；`_save_state` 写盘前把磁盘上的 ack（`acked_rev` / `file=""` /
  `final_acked`）并回来 —— **旧快照整份写回也不许复活已删的 body**。body 写入 + 账本更新在
  同一把闸里（否则 ack 会看到「新 rev、旧 body」）。

**P2/P3（观测 / 卫生）**

- **F11 proto 探测失败不是终审**：`proto_ok=False` 只挡 `PROTO_RETRY_SEC`，过后重探（旧 worker
  升级代码后不必等 hub 重启）；连不上与「没有这个端点」分开落结论。
- **F12 冲突要留得住**：冲突先 `mark` 再收摊（控制台能看出是哪门课），`done_total` 只对**首次**
  ack 自增（重复 ack 不再虚高）。
- **P3**：`_PumpState.misses` 从死计数变成闸（`OFFLINE_PUSH_DEAD_MISSES = PUSH_DEAD_MISSES*4`
  ⇒ pump 5s 一拍约 60s；到闸停拉取/心跳并打一行）；`OFFLINE_PUSH_PROTO` 去重（单一来源）；
  `_settle` 改名 `_settle_assignment`（避免与 `result_upload`/`upload_proc` 的同名组凑成 3）。

**测试**（10 条新用例 / 5 个文件；主路径仍是真 face HTTP + 真 `_HubQueue`）：

- `tests/hub/test_offline_push_dispatch.py` 6 条：F1 缺轮体 ⇒ assignment 一直不收摊、补上 body
  才落 it-002 + result、worker 的 final 才删；F5 普通轮 metrics（spy `store_offline_metrics`）
  与 oversize 轮（只有统计行、无 `it-NNN/`）；F2+F4 任务包内容逐字节 + 同输入同 id、无地板
  ⇒ 无 `resume/` 且 id 不同；F9/F10 认领只收「同 id 未完成」；F3 无应答 ⇒ `settling` + 重放。
- `tests/remote/test_deliver_outbox.py` 1 条（F8）：面进程 ack 后，训练子进程拿旧快照整份写回
  ⇒ 不会复活已删的 body/final；迟到 eval 行 bump 出的 rev2 新体也不会被旧 ack 误删。
- `tests/remote/test_offline_push_face.py` 1 条（F6）：历史 outbox 超限 ⇒ 新单 413、当前任务不受影响。
- `tests/remote/test_offline_boot.py` 1 条（F7）：`--floor-it` 只随 `--outbox` 出现、值对。
- `tests/remote/test_offline_push_supervisor.py` 补 1 条（F7）：`task.json.resume_it` 传成
  `push_floor_it`；老包缺键 ⇒ 0。

**门禁读数**：`nn-python-gate` 5079 passed / 2 skipped（ruff + mypy 绿）；文本断言口径 A 仍
**1495**（本轮 5 条新断言全部改成行为形态：argv 计数/集合包含、zip 成员逐字节、错误串
`startswith`）；复用账本同名 ≥3 仍 **96**（`_settle_assignment` 换名，不抬基线）。

**仍未做（W6，不在本轮范围）**：worker 重启恢复同一 `task_id`（`PushFaceState.task` 只在内存
里 ⇒ 重投会 `rmtree` 未 ack 的 outbox）、控制台行、真机 D1–D9 验收。

## §121 GPU push 的预推：worker 在跑时先推下一份（2026-10-24，用户指令「利用接单队列消除传输空转」· 决策 `DECISIONS.md` §2026-10-24-gpu-push-ahead）

push 腿此前的形态是**严格串行**：`pick_push_worker` 只挑 `busy=false` 的机器，`run_one` 把
payload 传完才开始等结果 ⇒ 上一份 PPO 收尾之后，下一份要先吃掉一次完整的大包上传（3–10MB，
慢链路几十秒），这段时间 GPU 是空转的。worker 侧其实早有一条**有界接单队列**
（`remote/worker_server.WorkerServerState`，`WORKER_QUEUE_MAX=8`），此前只有多课程同拍推送时才会
被顺带用到。

**现在的分工**：

- `common.protocol.pick_push_worker(..., ahead=N)`：第一轮仍是「空闲机」（逐字节旧行为）；**只有当
  一个空闲机都接不了时**才走第二轮——忙机若 `自报 queued < ahead` 且 `在飞 < concurrency + ahead`
  也接。备选方案「忙机也排第一轮」被否：那会改变多课程时的落点口径（同一台吃掉全部课程）。
- `PushDispatcher._dispatch`：名额判定改用**本拍就地累加**的计数（快照只回答拍开始时；不就地
  记账，一拍内多课程会全落到第一台机器上——`concurrency=1` 也能一次收三份）。**备份副本永不预推**：
  备份是保险不是吞吐，预推一份备份 = 提前烧一张 GPU 的可能。
- `remote.worker_server`：`WorkerServerState.get()` 认 `_pending`（排队单答 `{"state":"queued"}`），
  `/job/{id}/result` 对排队单回 **202 `{"status":"queued"}`**。不补这一格，hub 拿到的是 404，而 404 在
  `_await_result` 里等于「这台不要这份活」⇒ 当场回落换台，预推白传几十 MB 还把健康 worker 记进 avoid。
- `remote.push_client.submit_job` 回传 `status`（`accepted`/`queued`）——纯加法。

**两把时钟必须分开**（这是预推最容易写错的一处）：

1. `computing_at` 只在**第一次看到 running** 时打（`_mark_started`）。提前打点会让 `job_priority`
   在 `STRAGGLER_SEC=180s` 后把「还在排队」读成「掉队」，进而给排队单开一份多余的备份副本 ——
   用调度器的假时钟烧一张真 GPU。
2. 「推送后无结果」预算（`timeout_sec`，缺省 45min）从**开算那一刻**起算；排队期另有一把
   `queue_deadline`（同样是 `timeout_sec`），且只在「最后一眼还在队里」时生效（`last_queued`）：
   采样间隔跳过 running 那一拍的 job 不会被队龄误杀；隧道断了、`/result` 一直没答的排队单仍会被
   队龄兜住。排队期间 `heartbeat` 照常续租（hub 是租约持有人）。

**兼容与回退**：旧 worker 忙时回 409 ⇒ `submit_job` 抛 `RetryableError` ⇒ 回落队首换台（与改造前
同一条路，只是多一条日志）；旧 hub 不传 `ahead` ⇒ 逐字节旧行为。`hub-server --push-ahead 0` 是回退档；
`disp.state()` 里能读到当前深度。已知上限：hub 要等下一次 `/ping`（`PUSH_PING_SEC=30s`）才知道
「这台已经在跑」，所以预推最早在开跑后 ≤30s 发生——相对 10–30min 的 PPO 一轮可忽略。

**测试**：`tests/remote/test_hub_push_dispatch.py` 新增 3 条 —— 纯函数四闸（空闲优先 / 排队深度 /
`concurrency+ahead` 名额 / 避让）+ 真 `worker_server` 的预推闭环（假时钟：排队 8s、总龄 13s > timeout
10s，断言 `computing_at` 排队期为空、开算后才有、`requeued=0`）+ 回退档 `ahead=0`；
`e2e/test_worker_queue.py` 补排队单的 `/status`/`/result` 可读性。

## §120 hub 侧的离线 push 派发器（W5 落地，2026-10-24 · `plan/push-mode-notebooks.plan.md` §6.6/§6.7 · 决策 `DECISIONS.md` §2026-10-24-push-mode-w5）

W4 把「谁在服务、谁在训练」立在 worker 侧；W5 补的是方向相反的那一半：**hub 用自己的出站
连接去派单、逐轮拉产物**。四个新件：`hub/offline_push.py`(L3，派发器) ·
`hub/offline_push_assign.py`(L0，在途账本) · `hub/offline_ingest.py`(L1，共享入账面) ·
`remote/offline_push_client.py`(L0，客户端)。接线：`hub/boot.py --offline-push`（与 `--push`
相互独立、可同开）+ `GET /admin/offline-push-workers`（只读）。

**登记表复用 + 版本门挂在 `/state` 上**：`OfflinePushWorkers(PushWorkers)` 只换
`capability="offline_push"` —— 在线/忙闲/热重载/退避/`run_tick_loop` 全部与 GPU 派发器同一份实现
（第三份登记表会立刻漏掉一个修复）。多出来的唯一一件事是 `probe_proto`：`/offline/push/state`
的 `proto` 必须是 `offline_push_v1`，`proto_ok` 三态（`None` = 没问过）里派发只看 `True`。
为什么不能挂在探活（`/ping`）上：旧 worker 的 `/ping` 逐字正常，只有新端点会 404 —— 版本门
必须问那个**只有新 worker 才有的端点**，否则旧版本会收到一单它答不上的任务。

**在途 assignment 必须落盘**（`<traj_root>/offline-push.<port>.json`）：hub 重启（OOM / 换 token /
`systemctl restart`）之后要接着拉**同一单**。重派会换 `task_id`，worker 那边已跑完的轮次就成了
孤儿（`tasks/<旧id>/outbox` 里躺着，没人 ack）。恢复路径刻意**不重新上传任务包**：worker 可能已在
跑，`_resume_pumps` 只做「重新 claim（换 token）+ 继续拉」。文件里存 `cursor_it` 与 `revs`
（已入账那一轮的 rev）：`revs` 让 hub 看得出「我入的是 rev=0，worker 上现在 rev=1」（迟到的评估行
会把同一 `it` 的 rev +1），一个 `acked_it` 数字表达不了这件事（P0-3）。

**权威 = assignment，不是体**（P0-5）：push 路径上 course / run_id / pack_sha 都是 hub 选的，
worker 一个串包 bug 就能把权重写进另一门课/另一个 run —— 首写锁定与 409 都拦不住（它看起来
是一次合法的新写入）。所以 `hub/offline_ingest._authority_body` 按 assignment 校验：体自报的
`run_id`/`course` 有值且不符 ⇒ 409 + `conflict`，**不落盘、不推进 cursor**，并取消 worker 上那一单；
体缺 `run_id` ⇒ 用 assignment 的（旧 outbox 没这个键）。同一函数也是云机 `POST /offline/artifact`
的入账实现 —— 两条腿的校验与「段末盖章 / 滚下一段」不许各有一份。

**缺包 ⇒ 请导包，不是跳过**（P0-4）：push-only 部署里没有 pull 盘，导包入口原本只在云机的 claim 上。
派发器看见「没包」就跳过 ⇒ 那门课永远不会有包。这里接 `begin_pending_export` +
`trigger_pack_export`（与 claim 缺包分支同一份实现），并给 `stale_reason` 的旧包一条独立的
「请重导」腿 —— 旧包比没包更危险（云机会从旧起点重跑几十轮）。

**段末 final**：worker 的 `state.final_ready` ⇒ 拉 `result` → `ingest_offline_result`（盖章 /
滚下一段与云机 POST 同一条腿）→ `release` → ack(`result=true`) → 丢账本。worker 报
`failed/cancelled/done` 却没有 result 体 ⇒ 先收完已完成的轮，再 release + 收摊（不当失败重试）。

**ack 只看 rev**：`{task_id, result, upto_it, revs}` 交给 `deliver_outbox.ack_outbox` 的同一套语义
（worker 侧唯一实现）—— 迟到评估行的 rev+1 不会被删掉。

**每单一条 pump 线程**：几十 MB 的逐轮 body 绝不阻塞调度拍；一拍 = 重载 → 到点探活 → 版本门 →
续跑 → 派发。心跳（60s）**只续 TTL**，活性仍只认 `progress_offline`（心跳不作活性，与
`lease_verdict` 同一把尺子）；每拍最多拉 8 轮（积压 200 轮不会把一拍拖成十分钟）；派发失败按
`course` 冷却 120s。

**用例**：`tests/hub/test_offline_push_dispatch.py`（7：真 face loopback 主路径 —— 派发→两轮→
段末→盖章；hub 重启续跑不重传；旧 worker 不派发；缺包请导包；权威冲突；run_id 补位；串课拒收）·
`tests/hub/test_offline_push_assign.py`（5：落盘/重启/set_fields 不造单/drop/坏文件）。分层：
`hub.offline_push`(L3) · `hub.offline_ingest`(L1) · `hub.offline_push_assign`/`remote.offline_push_client`(L0)。

## §119 离线 push 的 worker 侧（W4 落地，2026-10-23 · `plan/push-mode-notebooks.plan.md` §6 · 决策 `DECISIONS.md` §2026-10-23-push-mode-w4）

W3 把「产物怎么落盘」立住了；W4 立的是**谁在服务、谁在训练**。四个新件：
`remote/offline_push_face.py`(L2，纯 HTTP 面) · `remote/offline_push.py`(L3，supervisor) ·
`remote/offline_push_task.py`(子进程入口) · `remote/push_tunnel.py`(L0，quick tunnel 三件)。

**一单一个 outbox**：`<work>/tasks/<task_id>/outbox`。共用一份 outbox 会把 A 课的轮次留在 B 课的
`state.json` 里，hub 按 `it` 拉就会拿到别人的权重 —— 串课不可能发生是**目录结构**保证的，不是靠
调用方自觉。`tasks/<id>` 只在整包校验通过后才出现（先落 `incoming/` 再 `replace`）。

**收包的五道闸**（全部在「受理」之前，任一不过 ⇒ 400，且不污染 `tasks/`）：
`Content-Length` 有界（2GiB，超限 413 且不落半截）· 防 zip-slip（拒绝绝对路径/`..`/符号链接）·
`task.json` 的 `proto` 必须是 `offline_push_v1` · `pack_sha256` 逐字节对账 · 包名里的课程 ==
`task.course`。重投同一 `task_id` = 202 duplicate（hub 超时重试不重复 spawn）；在跑时给别的单 = 409。

**`busy` 的定义**（hub 据此不派下一单）：在跑**或**跑完但 `final` 未 ack。窗口里 `phase` 五态
`running/cancelling/done/failed/cancelled`；只有 `result=true` 的 ack 把 phase 收回 `idle`。

**ack 只有一个实现**：`deliver_outbox.ack_outbox()`（模块函数）。服务进程不跑补传腿（腿在训练
子进程里），它只能读同一份 `state.json` —— 两边各写一份「删哪些」就是两套 rev 语义（P0-3 要防的）。
跨进程**刻意不锁**：唯一竞态是子进程刚写的新轮还没进服务进程手里的账本，那一轮会在 `pending()`
重现并重新物化（幂等，代价一份重复 body）；反过来的顺序（服务进程旧快照覆盖 child 新账本）才会丢。

**supervisor 只装配，不训练**：face + `Registry`(kind=`offline_push`) + cloudflared；收到任务后起
`remote.offline_push_task` 子进程（stdout/stderr → `<task>/run.log`，`/state.error` 带尾巴）。
训练放子进程的理由是**状态面必须一直答得上话**：训练会吃满 CPU、注册进度钩子、解 `code.zip`，
一次 OOM/`SystemExit` 不该把 `/state` 一起带走。取消 = 写 `stop` 文件 + 有界等（120s）→ terminate；
`plan_run` 在**轮边界**看它（`state="cancelled"`，产物自洽可续跑）。

**`push_mode` 不是第二条训练链**（P1-9）：差异全在 `run_one_course` 的入参（包/锚点/outbox 由任务
给）——这条腿**不探 hub、不取包、不取锚点、不装 HTTP 打点、不打交付 zip**，产物写 `--outbox`
（W3），进度写 `<outbox>/progress.json`（`seq` 跨重启续上）。用例把「不探 hub」钉成**抛异常的替身**
（不是「没断言到」）—— 漏接一条就会静默发一个出站请求，而那正是 push 要逃离的那一侧。

**notebook 的代码来源变了**：push 要**完整仓库代码**（4 个引导文件不够 import `remote.offline_push`），
顺序是 hub `/code`（有界 `code_wait_sec`）→ GitHub clone → 本机任务包 `code.zip`，全失败 FATAL；
这一段必须早于 `_load_boot`，且 `mode` 缺省仍是 `pull`（旧路径逐字节不动）。

**共用 quick tunnel**：`find_cloudflared` / `start_quick_tunnel` / `tunnel_url_of` / `stop_proc` 下沉到
`remote/push_tunnel.py`(L0)，GPU push 的 `run_push_worker` 改为调用同一份（安装逻辑只此一处）。

**用例**：`tests/remote/test_offline_boot_push.py`（11：argv 形状 / 零 hub 调用 / 本机优先不复放包 /
本地打点与撤销 / stop-file 接线）· `tests/remote/test_offline_push_face.py`（17：真 HTTP —— Bearer、
版本门、收包五闸、zip-slip、409/413、round/result/progress、带 rev 的 ack、cancel、启动清扫）·
`tests/remote/test_offline_push_supervisor.py`（7：脱敏 cfg、无 cloudflared 返 -2、注册/注销、真子
进程 rc 与日志、任务入口接线）· `tests/remote/test_offline_notebook.py`（+2：push 代码早于 bootstrap、
markdown 自述）。

## §118 本地 outbox：push 腿的落盘面（W3 落地，2026-10-23 · `plan/push-mode-notebooks.plan.md` §6.4a · 决策 `DECISIONS.md` §2026-10-23-push-mode-outbox）

push 模式没有「节点 → hub」的 POST（hub 经隧道来拉），所以补传腿的产物要落成文件。本节点的是**已落地**
的 W3 与四条"错了就静默丢数据"的语义。模块：`remote/deliver_outbox.py`（L1，`LocalOutboxDeliverer`）。

**`--outbox` 与 `--no-deliver` 的不变量（P0-1）**

- 这两道闸原来各管一边（`deliver=not args.no_deliver` 与 `make_deliverer` 的 hub_url 早退），push 段
  正好两个都命中 ⇒ **没有报错**：训练照跑、outbox 永远空、最后被 hold stale 判掉线。现在
  `make_deliverer` / `open_run_context` 的 outbox 分支**先于** hub_url/token 判定，`--outbox`（不管有没有
  `--no-deliver`）一定有一条腿。
- `run_loop.main` 在 `--outbox` 下**不回填**任务包里的 `hub_url`：回填它就变回 HTTP 腿，而包里不带 token
  ⇒ 又落回"静默什么都不做"。
- 正反两面都钉住了：`--outbox` 下 body 真的出现，且全程**没构造过** `OfflineDeliverer`（断言
  "没有 `/offline/artifact` POST"太弱：探活、统计批、备份腿都不走那条路径）。

**outbox 形态**

- `state.json`：`rounds{it:{rev,file,bytes,sha256,weights_fp,acked_rev,oversize}}, owed_reposts,
  final_ready/final_acked, floor_it`；`rounds/itNNNN.json` = **完整 wire body**（与 HTTP 腿同字节，因为两边都调
  `deliver_parts.build_round_body`）；`metrics/itNNNN.json` = **每轮一份统计体**（亦是 `store_offline_metrics` 的入参）；
  `final.json` = `build_result_body` 的输出。
- 不做"服务端按需重建"（plan §6.4a）：服务端是启动期从 `/code` 拿的 boot 版本，按需重建会让"服务端代码"与
  "训练代码"两个版本漂开。代价一份临时权重副本（WARN 2GiB / MAX 4GiB：`OFFLINE_PUSH_OUTBOX_{WARN,MAX}_BYTES`）。
- `oversize`（> `OFFLINE_ARTIFACT_BODY_MAX`）的轮不写 body，但**统计照写**：y31-null 的教训是"没权重体的轮连 row
  一起丢 ⇒ 控制台整段空白"。

**rev 与 ack（P0-3）**

- `rev` 只在重投时前进：`submit_eval_round`（迟到评估行）⇒ `rev+1` + 覆盖同名文件。
- `ack(upto_it, result, revs)` **带 rev**：只删「本次 ack 的 rev == 当前 rev」的 body；hub 看到的旧版 ⇒ **不删**，
  它下次按新 rev 重拉。`result=true` 才删 `final.json`。无条件删 `it<=upto_it` 的旧写法会把刚建好的"迟到评估行"
  通道吃掉（HTTP 腿靠 `_degraded`/`owed_reposts`/`?parts=metrics` 撑着，push 腿没有那两条）。
- `floor_it`（落地时补的判据）：`it <= floor_it` 不物化，值 = 派发时 hub 的 cursor（任务包的 resume 锚点）。
  **缺省 0 = 全部物化**：地板给高了的代价是永久丢那几轮，给 0 只是多发几份 hub 按内容去重的重复体。

**进程内降级是常态（P1-10）**

- 任务包里的 `code.zip` 是导出那一刻的快照，旧 `remote/deliver_worker` 不认 `--outbox` ⇒ `unrecognized
  arguments` ⇒ `DelivererProcess` 走既有的 sticky 降级。降级目标按模式选：outbox 腿 → `LocalOutboxDeliverer
  (background=True)`（同一个目录、同一份实现），HTTP 腿 → `OfflineDeliverer`。
- 因此 `LocalOutboxDeliverer` **同时**支持子进程（`background=False`，`deliver_worker` 的 tick 里 `sync()`）与进程内线程
  （`start()` 起 daemon）+ 同步三态；两个模式写出来的文件逐字节一致。
- 子进程循环**复用**：`sync/pending_anchors/unsent_reposts/mark_repost/deliver_result/close/status` 在两条腿上
  同形，`deliver_worker` 只多一个构造分支。

**装配与层号（P1-1 的延伸）**

- `deliver_parts` 是唯一装配器：`rounds_with_rows` / `row_for` / `build_round_body` / `build_result_body` /
  `build_metrics_body`。`row_for` 从 `OfflineDeliverer._row_for` 原样抽出（两边同判据）。
- `deliver_outbox` 对 `deliver_parts` 是**注入**（`OutboxParts` Protocol）而不是 import：import 会让它变 L2，把
  `deliver_proc` 顶到 L4 并级联 `plan_handoff`/`run_loop` 重排（`test_every_layer_number_equals_its_topological_rank`）。
  现在它是 L1（`artifacts`/`delta_files`/`common.*`）。

**用例**：`tests/remote/test_deliver_outbox.py`（13：字节对账 / rev+ack / 统计 / oversize / 地板 / 后台与收线）·
`tests/remote/test_run_loop_outbox.py`（4：`run_standalone` 零 HTTP、`main` 不回填 hub_url、工厂兜底、注入边界）·
`tests/remote/test_offline_deliver_proc.py`（+2：子进程真收 `--outbox`；起不来时进程内仍产出）。

## §117 节点能力注册 + 代码优先的 push 启动（2026-10-23 · `plan/push-mode-notebooks.plan.md` · 决策 `DECISIONS.md` §2026-10-23-push-mode-notebooks）

用户口径：worker 只注册一次，之后 hub 用出站连接经 worker 的稳定隧道推任务、拉产物。设计全文在
plan（含评审的 5 个 P0 + 10 个 P1，已逐条写回）；本节只记**已落地**的 W0–W2 与三条最容易踩错的语义。

**W1 能力注册（hub 面）**

- `POST /admin/nodes/register` 新增可选 `kind`（`sampler`/`gpu_push`/`offline_push`）。**`kind` 缺席
  = 一个能力键都不动**：老采样客户端每会话注册一次，把缺省当声明就会静默删掉控制台手工挂的
  `gpu_push`（评审 P0-2）。显式 `kind` 才「先清 `NODE_CAPABILITIES` 全部键、再写本次那一个」。
- 探活按 kind 分流：采样走 `distribution.node_ping`（`/v1/ping`），push 两态走新的
  `distribution.push_node_ping`（`GET /ping`，Bearer）——打错端点会让每台都 422 或都通。
- 三条 200 出口（`created`/`updated`/**`unchanged`**）都回显 `kind` + `capabilities`；`unchanged`
  是 worker 重启最常命中的那条，漏了它就会每次重启喊一次 `old_hub` 假警报（评审 P1-6）。
- `get /admin/nodes` 读面加两个能力键（仍不回 `authKey`）。`PushWorkers(capability=…)` 让 GPU 与
  离线两条派发腿共用一个登记表类：能力只决定「哪些节点算数」，探活/热重载/忙闲语义一份。

**W2 GPU 自动注册（worker 面）**

- 注册客户端下沉到 `remote/push_register.py`（`rollout_node` 改为同名 re-export）：纯函数 +
  `register`/`unregister` + `Registry`。退避 `2s→120s`、`auth`（401/403）立即放弃、应答缺
  `capabilities` 记 `old_hub` 且 WARN 只一次（附可粘贴的 `nodes[]` 片段）。
- `node_id` 按角色稳定（`gpu-<env>` / `offline-<env>`，CFG 可覆盖），与 `rollout-<env>` 同口径：
  hub 的 unregister **不删条目**，随机 id 会让节点列表随 VM 重建线性增长（评审 P1-5）。
- `run_push_worker` 在隧道 URL 到手（或 `already_serving`）后注册；主循环每 15s 用
  `cloudflared.log` 检 URL 换名并重注册；`try/finally` 一律 `unregister()`（含 Ctrl-C / 会话到顶 /
  serve 早退）。`/job`、`/ping`、结果拉取协议零改动。
- `battle.cloudflared.ipynb` 的 **push 分支从 pull 分支拆开**（评审 P1-4）：原来共用同一段 `/code`
  循环，把 push 的有界等待改在那里就会让 pull 从「等 1h」变成「10 分钟 FATAL」。现在 pull 逐字节
  不变；push 走 `registry_url or hub_url` 的 `/code`（`code_wait_sec` 缺省 600s，401/403 转下一源）
  → GitHub clone（日志打 `source=github @sha12`）→ 最后才是 `allow_push_first` 的内联 bootstrap +
  内联注册。代码先到位再起服务/注册：否则 hub 不知道 URL、服务没起，job 永远不来（注册死锁）。

**为什么 push 启动必须「代码优先」**（plan §1.2）：没有 code.zip ⇒ 只有 bootstrap server；没登记 ⇒
hub 不知道 URL ⇒ 不推 job ⇒ code.zip 永远不来。所以 push-first 只是最后兜底，不是默认。

**未落地**：W3 outbox 地基（`--outbox` 与 `--no-deliver` 的不变量、带 rev 的 ack、metrics 批、
result body 进 `deliver_parts`）、W4 worker 服务端 + `push_mode`、W5 hub 离线派发器（缺包请导包、
body 权威在 assignment、`proto` 门）、W6 韧性/观测。语义已按评审修正在 plan 就位。

## §116 云机掉线后本机自愈：采集裁决补两格 + 降级是**正交标记**（2026-10-23 · `plan/offline-hold-stale-fallback.plan.md` · 决策 `DECISIONS.md` §2026-10-23-goalnn-hold-stale-fallback）

用户口径：「接管掉线应该是自动的」，不该每门课每掉一次线就手工改 `rl-config.json`。现场形状：
y31-null（`rollout_src=node` + `target_transitions=24576`）在云机 hold 静默 113 分钟后，每轮
`_remote_iter` 的互斥守卫 `SystemExit` ⇒ **整门课下线**，只有人改配置才能回来。

**采集裁决从「三选一」扩成四格**（`worker/loop_round.resolve_collect`）：

```
held（hub live ∨ 文件新鲜）        → COLLECT_HELD（本机完全不采样）
lapsed（hub **显式**答 stale）      → LOCAL + fallback="hold_stale"
node 与 target_transitions>0      → LOCAL + fallback="node_unavailable"（结构性，与 hold 历史无关）
其余                               → 按 src 原样（含「从未有过 / 已交还 / hub 问不到」）
```

四条教训：

1. **降级不能是第四个采集枚举**。`_node_rollout = mode != COLLECT_LOCAL` 决定本机**跑不跑 PPO**；
   加一个 `COLLECT_FALLBACK_LOCAL` ⇒ 本机采样却跳过本机 PPO（iter 在涨、权重不变、不报错）。
   所以 `mode` 只有三值，降级是旁证 `fallback`，日志/账本/读面各自读它。
2. **「掉线」只认 hub 的显式负事实**。`tmp/loop-control.json` 的 `held` 是控制台**探 hub 时整份重写**
   的缓存；拿它的「条目过期」判掉线 = 「控制台很久没探过 hub」，trainer↔hub 断网而云机正常时本机
   就开跑 = **双跑**（比下线严重）。hub 问不到 ⇒ 不降级（PPO 也走 hub，采了也发不出去）。
3. **结构性那一格必须与 hold 历史无关**。交还 / 强制解除会把 hold 清零，此时 `lapsed` 永远不触发，
   而这类课的 node 轮在本机侧 build 不出 spec、云机也领不到 ⇒「等云机」= 永久停摆。
   `node_volume_conflict` 是**能力判据**（`iter_job.build_iter_spec` 不带 volume），不是「永远互斥」：
   离线计划那条路（`plan.iter_spec` + `_volume_plan_block`）已支持 volume，将来接进 live spec 时
   本函数返回 `""` 即自动解除。
4. **配置冲突只跳一轮，不拖垮整门课**。`_remote_iter` 返回 `ROUND_SKIP`（不再 `SystemExit`）⇒
   `LoopRunner._map_outcome` 走**普通** RETRY（`RETRY_BACKOFF_SEC=30s` + 5 连击），**不能**复用
   `same_iter`：那是 0 退避，毫秒级烧完三次重试再下线。开课处（`open_course`）只 WARN 不拒启——
   serve 每次启动都会走那里，拒启 = trainer 一重启就把在跑的课打下线。

**可见性（零新通道）**：trainer 日志一行（`fallback` 去重 ⇒ 同原因只喊一次，引擎重建后允许再喊）；
`iteration.collect_fallback` 只在降级轮出现（普通轮逐字节不变）；控制台每课行 `collectFallback`
来自 `rollout_src`（与训练侧同一解析器）+ hub `hold.state=="stale"`，**且要求 `state` 真的给过**
（`stateExplicit`：`parseHold` 为派发把缺 `state` 默认成 stale，横幅吃那个默认值会在旧 hub 上误报）。

**契约（不承诺「立刻」）**：hold 只在轮边界问一次 ⇒ 云机中途夺回时，本机最迟本轮结束退让；
本轮已采 shard 带 `collect_fallback` 归本机批，不承诺采集中途停（要做得在批边界加 hold 检查）。

**门禁**：nn `tests/{worker,trainer}` 子集 70 passed · e2e supervisor 11 passed · ruff/mypy ✓ ·
`bun run check` 2617 pass / 0 fail · dashboard typecheck + 1799 pass / 0 fail · `bun run build` ✓。

## §115 轮形态在**写盘时**定：锚点轮（首轮 ∪ eval 轮）两件整份、其余 delta（2026-10-23 · `plan/anchor-full-rounds.plan.md` · 决策 `DECISIONS.md` §2026-10-23-goalnn-anchor-full-rounds）

用户口径原话：「首轮和 eval 轮发整份 weight 和 opt，其它轮发 delta」。落地把它从**投递侧的档位
判断**搬到了**写盘时的轮类型判断**（`remote/round_forms.py`，L2）：

```
plan_run._run_iteration        → forms.prepare_manifest(m, it)   锚点：弹 w_fmt（worker 回整份）
ArtifactStore.checkpoint(hook) → forms.after_write(it, it_dir)    非锚点：opt.tar 就地写成 BOD1 容器
```

四条教训（写下来是因为每一条都足以静默地把这个 plan 变成零收益）：

1. **基准只能是「盘上最近一份整份」**。hub 的落地器按 sha256 逐字节找基准（`opt_standard._base_tar_bytes`），
   而重打出来的 tar 字节随 mtime 变（`opt_delta.rebuilt_opt_tar` 自己写着）⇒ 拿「上一轮重建出来的那份」
   当基准，`base_sha` 在 hub 侧**永远对不上**，第一轮 delta 之后整条链在 hub 上都解不开。双方逐字节
   共有的整份只有**锚点轮与回落整份的那几轮**。
2. **容器写回 `opt.tar`，不改名成 `opt.delta`**。`opt.tar` 同时是 deliver 腿发什么（`_post_artifact`
   只读 `opt_path`）、hub 侧 duplicate/conflict 判据、下一轮装载的输入；改名 = 补传一个字节 opt 都
   不发（`opt.tar` 不存在就发空）。这条链一直的口径是**内容才是权威**（`delta_files.head4/named_for`）。
3. **形态改写要注入**（`ArtifactStore(after_write=…)`）：`remote.artifacts` 是 L0，`round_forms` L2
   且吃 torch ⇒ 自己 import 就是向上边（`tests/test_remote_dag.py` 连延迟 import 也算）。
4. **`eval_every < 2` 不装**（缺省就是 1）：装了等于「每轮都是锚点」—— opt 与今天一样，权重从
   delta（127 KB）退回整份（387 KB），**净亏 ~267 KB/轮**。绝不把缺省补成 5。

**读数**：`status().opt_form/opt_saved_bytes`（从**实际发出去的** `opt_tar_b64` 长度量，参照=最近一份
整份）、hub 两处 `offline_artifact` 行都带 `opt_form`（`delta_files.form_of`）。**一个字节都没省时
读数必须是 0**（没见过整份就不计），否则「省了多少」变成假读数。

**顺带修的漏传（S6）**：补传体不再摘 `perGame`/`perGameSecs`。这条腿是云机逐局明细的**唯一**实时
通道（权重体送出过的轮次被记进 `_metrics_sent`，不会再走统计批）⇒ 摘掉就是永久丢（现场 y31-null
28 轮全走权重体、0 条 `offline_metrics`、控制台耗时/击杀/承伤/残血/道具全空）。代价 4.3 KB/轮。

**别接的线**：`deliver_parts.full_parts_for` / `OfflineDeliverer._full_parts_for` **今天没有生产调用点**
（只有 `tests/remote/test_deliver_mode.py` 在调）。接上它 = `full` 档把非锚点轮重新展开成整份 ⇒ 本
计划的省量归零且无人察觉；两个 docstring 里都写了这句。

**体量（实测口径）**：500 轮 / `eval_every=5` 全整份 opt ≈ 311 MB；本形态 ≈ **198 MB**（−36%），
比「连 eval 轮也 delta」少省 ~60 MB —— 那 60 MB 买的是**eval 轮可单独装载**（`resume_anchor` 只认
整份，门判据/控制台读数都指向那一轮）。磁盘反而变少：非锚点 opt 615 KB → ~154 KB。

用例：`tests/remote/test_round_forms.py`（判据/形态/单独装载/缺基准/结构变化/幂等/读数/`run_plan_job`
接线面）、`tests/remote/test_offline_deliver.py`（S6 + S4）、`tests/hub/test_offline_backfeed.py`（账本 `opt_form`）。

## §114 notebook「中途取回」cell 也接上整份：`package_pending_full` + 落地失败连续 3 轮停试（2026-10-22 晚 · §113 的 Q5 收尾 · 决策 `DECISIONS.md` §2026-10-22-goalnn-notebook-pack-full-wiring）

§113 把段末自动包修好了，但**人点的那一格**（`_ob.package_pending(CFG, _log)`）还是打差分包。
现在接上了，三个事实值得记住：

1. **不是「拿不到 blob 根」**：`_blob_roots_of(work_dir)` 一直是现成的（`<work_dir>/blob_cache` ·
   `<work_dir>/code_cache/blob_cache`），只是 notebook 那条腿没调它。判据已下沉成
   `land_provider.blob_roots_of`（`plan_handoff` 转发），notebook 与云机共用一份。
2. **落地成本≈0**：40 轮 × 100k 参数（≈391KB/轮）实测——sidecar 全命中时纯落地 **0.01s**；
   整包墙钟 **2.84s**（71ms/轮），几乎全在 zip 压缩。所以「人点一下坐着等」不是理由。
3. **真正的风险是失败路径，已用「连续 3 轮停试」封住**：基准链断时每次 `standard_weights_copy`
   都是新的 `_SearchContext`（逐轮扫）⇒ 逐轮重试会变 O(n²)。`land_provider.MAX_FAILURES=3`
   让第 4 轮起直接跳过（响亮一行），整包从「不可估」变成 40 轮 **2.16s**（其中约 2s 仍是 zip）。

**契约也在这里从 `full_for(it)` 扩成 `full_for(root, it)`**：`package_pending` 逐课程换 `src_root`，
一份提供者要能给多课程复用；三条出口与 `plan_run._pack_full_for` 全部改到 `land_provider.provider`
（唯一实现，`plan_handoff._blob_roots_of` 也改为转发它的 `blob_roots_of`）。§113 里写 `full_for(it)`
的地方按本条读。

形状（分层仍然一格不动）：交付面 `package_pending` 是 L0、落地器是 L1 ⇒ 在 L0 里 import 就是
向上边。所以由 standalone 的 `offline_boot` 做延迟 import 并绑好提供者：

```
offline_boot.package_pending_full(cfg, log)        # 新入口（cell 调它）
  └─ land_provider.provider(blob_roots=<cfg.work_dir 推>)   # L2，weights+opt 各自成败
  └─ offline_deliverable.package_pending(..., full_for=…)   # 定义唯一，仍住交付面
```

**老 notebook 不坏**：引导格没拉 `land_provider.py` ⇒ `_load_land_provider()` 抛 ImportError ⇒
`_landing_provider` 退回 `None` + 一行「包内权重是回传件」；包照出。新 notebook 的引导格、
raw 兜底名单、`sys.modules.pop` 名单都已带上 `land_provider.py`。

---

## §113 打包出口接上「整份」：`.weights-standard` 复用 + 注入式 `full_for`（2026-10-22 · `plan/offline-full-weights-backup.plan.md` v3 · 决策 `DECISIONS.md` §2026-10-22-goalnn-offline-full-weights-backup）

现场（`reports/y28-steady-20261021.md`）：离线包 469 成员 / 52.7MB，232 份 `it-*/weights.json`
**全是** 149KB 的 `BWD1`（`delta-i16`），本机一份都解不开 ⇒ 控制台只能评估到 it63。

### 根因一句话

delta 只该活在「回传进程 ↔ hub 落地器」之间（`hub/deltas.py` 模块头），而云机产物目录存的是
**回传件**（`plan_run._weight_bytes` → `checkpoint`）；三个打包出口（`artifacts.zip` /
`LATEST.zip` / `write_deliver_zip`）直接拷字节 ⇒ 落地器全程没机会跑。
**不是导入器的错**，是打包出口少了那一步；`base_sha` 指云机自己载入的 init ⇒ 只能在云机上落。

### 设计（三件，都很小）

1. **注入，不搬家**：`ArtifactStore.finalize(full_for=…)` / `write_deliver_zip(full_for=…)` /
   `package_pending(full_for=…)`；`full_for(root, it) -> {包内名: 整份路径}`（契约在当日晚些时候
   从 `(it)` 扩成 `(root, it)`，理由见 §114），缺键 = 落不下来（保留原件）。
   实现住在 L6 的 `plan_run._pack_full_for`（当晚改为 `land_provider.provider`，见 §114）。**为什么不能 import**：`remote/artifacts` 是 L0、被
   `hub.store_offline`(L1) 直接 import，自己去 import 落地器(`weights_standard` L1) 就是向上边
   （`tests/test_remote_dag.py`）；搬 `hub/deltas.py` 到 `remote/land_stage.py` 会重编号整张账本。
2. **复用已经在盘上的 sidecar**：云机每轮开跑前就调 `standard_weights_copy(prev_weights, store.root)`
   （2026-10-15 的既有行为）写 `<store>/.weights-standard/<sha16>.json`；`prune_caches` 只扫
   `cache_root` 的三棵内容寻址缓存，碰不到产物根 ⇒ 历史轮打包时**一次 `is_file()`** 就够，
   只有末轮要现场落（基准走 `blob_root` 的 `_cas_hit`，O(1)）。
3. **形状与 hub 树逐字同形**：包内整份顶成 `weights.json`、原件旁存 `weights.delta`（`_round_names`
   那次事故的教训：只认一种名字 = 对真抽屉永远返回 None）。

### 两态判据（三个读者共用一条口径）

账本行 / `state.last_weights_fp` 记的永远是**回传件**的 sha（`artifacts.py:405` 的语义不变），而
落地后盘上多了整份 ⇒ 三个读者都要「两态都认」，否则落地过的包会报假红甚至整轮不发账本行：

| 读者 | 判据 |
|---|---|
| `deliver_zip` 的 `rows-fp` | `_weight_fp_matches(it_dir, fp)`（整份或原件命中即绿） |
| `deliver_zip` 的 `state-fp` | 同一个函数（`state.last_weights_fp` 也是原件 sha） |
| `offline_deliver._row_for` | `weights_fps(root, it, prefer=fp)`：先试传入 fp（**不读盘**），再试同轮两份的实算 sha |

### 成本（诚实账）

- **包体是唯一真成本**：两版都进包 ⇒ 每轮 +394,685B（= 整份本身，**不是**「整份−原件」）
  ⇒ 238 轮 ≈ +93.9MB **裸字节**；f32 JSON 的 zip 压缩率未实测，这个数是上界不是预测。
- **回传字节零变化**：落地只发生在打包时，上行仍是 delta ≈149KB。
- **产物根零变化**：只用 `standard_weights_copy`（写 sidecar）。**严禁**把产物路径喂给
  `ensure_standard_weights` —— 它对「叫 `.json` 却装着容器」的输入是**就地改写**
  （旁存 `.delta` + 覆盖 `.json`）⇒ deliver 腿字节变、账本指纹全变、同轮重传被 hub 判 409。
- **`LATEST.zip` 不落**：它是每轮重写的便利件，加落地就是往训练热路径上叠 I/O。

### 未做 / 待现场

`<store>/.weights-standard/` 的真实份数、单轮 land 墙钟、加整份后的 zip 实测体积，以及换机验收
（无 `blob_cache`、无 `nn-training/weights/` 的机器上导入 + `eval_a_once` 400 局）——见 plan §5/§7。

**notebook 里那个「中途取回」cell**：本条落地的同一晚也接上了（`package_pending_full`），
含「落地失败连续 3 轮停试」的封口与 40 轮实测墙钟 —— 见 **§114**（上文那句「故意先不注入」
已被 §114 取代）。

---

## §112 实时体只发**锚点轮** + 逐局评估行过白名单 + `perGame` 走包（2026-10-22 · `plan/offline-deliver-stall.plan.md` §9.6 · 决策 `DECISIONS.md` §2026-10-22-goalnn-offline-realtime-anchor-and-slim）

§111 修的是「失败之后不许卡住」；这一条修的是**体本身**——它决定抖动期一次尝试要背多少字节。

### 体量从哪来（实测 2026-10-21，逐件算）

| 件 | 上线字节 | 说明 |
|---|---|---|
| `weights_json`（delta） | 122,892 | 不可再生，必发 |
| `opt_tar_b64`（delta） | 153,960 | Adam 动量，必发 |
| `row` | 45,135 | 含 `perGame` 34 局；**聚合列只占 ~1KB** |
| `eval_rows`（400 局） | 920,011 | 2.3KB/行，其中**分析列**（v8–v13、分敌种、`moveHist`/`decisions`/`stopRuns`）是大头 |

非 eval 轮 322KB · eval 轮 1.24MB。抖动期前者能过、后者过不去（§111 时间线），所以减体的
两个抓手是「逐局行过白名单」与「`perGame` 不上实时体」。

### 1）逐局评估行 → 白名单（`EVAL_ROW_WIRE_KEYS`）

实时体那份逐局行只保留**两类读者要的键**：

- hub 合并去重：`event/iter/wver/stage/seed`（`worker/eval_rows.eval_row_key` 逐字依赖，少一个
  就会被并成一行或落哨兵键 `(None,"",-1,-1)`）；
- 控制台逐局表与聚合：`win/cleared/outcome/ticks/kills/score/quality/playerDamageTaken/
  playerDeaths/puGotTank/powerUpsCollected/dims/time/node`（`dashboard/src/server/iters.ts`
  的 `EvalGameRow` 与 `residualHpFromFields`；`dims.loot` 是 spawn 反推的来源）。

**丢掉的不是数据，是通道**：`eval_log.jsonl` 整份由抽屉（`remote/backup_drawer`）与离线包
（`remote/deliver_zip`）带走，分析列（`tools/lever_scan.py` 读 `moveHist`、metrics v8–v13 族）
照旧能在包到达后读到。代价明写：**包到达之前**，控制台看不到这些列。

读数：`status()['eval_rows_bytes'] = (投影前, 投影后)`，`_throttled_log('eval-slim')` 每轮最多一行。

### 2）`perGame` / `perGameSecs` 不上实时体（Q2 的答案）

`row` 里唯一随局数线性长的是 `perGame`（34 局 ≈ 45KB）。hub 落它的唯一去处是
`<课程>/it<N>/per-game.json`，而那个文件**本来就是随包到达的读数面**（`remote/deliver_zip`
导入时也写它）。所以：实时体里摘掉这两个键（浅拷，本地 `metrics.jsonl` 一字不动），
`status()['pergame_deferred']` 报这一轮摘了几局。
代价：包到之前该轮的逐局弹窗是空的；聚合列与趋势列不受影响。

### 3）实时链路只发**锚点轮**（`pending_anchors()`）

- **锚点 = 有 A 层评估读数的轮次**（`eval_log.jsonl` 里 `event ∈ {eval, eval_summary}` 且无
  `source` 的 `iter`，与 `_eval_rows_for` **同源同判据**）。锚点间隔 = `eval_every`（plan D-2，
  不新增旋钮）；段末 / 子进程收线时**额外带上最新那一轮**（D-1 末轮强制补发），否则最后一段
  的进度永远差几轮，续跑要多跑一遍。
- ★ **`pending()` 一个字没窄**（D-3）：抽屉、`status()`、`idle` 退出与对账仍吃全量。
  非锚点轮因此仍然进抽屉（第二副本）并进离线包，只是**不进实时体**。这是与「把 `pending()`
  改窄」的关键区别——后者会让 4 轮既不上传也不进抽屉（评审 P0-2 的静默丢权重）。
- 没有 A 层评估的腿（`eval_log.jsonl` 缺失/为空）⇒ 锚点集为空 ⇒ **退回全量**。这不是旋钮，
  是数据条件：没有锚点可用时「只发锚点」等价于「一轮也不发」。
- 读数：`status()['pending']`（全量欠账）与 `status()['pending_anchors']`（这一拍真会发）必须
  一起读；`_log_diag` 两个都打。子进程 `idle` 退出判据改为 `pending_anchors()` 空 + 无重投。

### 验收（`tests/remote/test_offline_deliver.py` 新增 6 条）

在 `HEAD` 的 worktree 上 **4 红 2 绿**（两条是护栏：去重幂等、无锚点退回全量），改动后 6 条全绿；
`nn-training/tests/remote` 1437 条全绿。白名单用的是「用例自己写一份契约」而不是 import 实现里的
常量——否则就是拿实现验证实现。

## §111 补传在抖动期**失败可以、不许卡住**；陈旧 hold 不许被 hub 重启无限续命（2026-10-21，用户报障「云机补传 24 连败后再没回传过 / y28 两课跑完还要重启 trainer 才能领新课」· `plan/offline-deliver-stall.plan.md` v2 · 决策 `DECISIONS.md` §2026-10-21-goalnn-offline-deliver-not-stuck)

**现场 A（补传）**：`y28-nowinhit` 05:53–05:55 逐轮成功（非 eval 轮，体 322KB），05:57 起
`[eval-cloud] it70 开评 400/400` ⇒ 该轮体涨到 1.24MB ⇒ 之后 6 分钟**零送达**、积压 13→14 轮。

**现场 B（hold）**：`y28-steady` 跑完 6.9 小时后 `/offline/hold` 仍是 `state=live /
progress_ago=300.0 / expires_in=600.0`，两次采样（间隔 103.7s）**两项都恰好不变**。

### B 的根因：恢复宽限每重启一次就续 600s（不是「训完还在打点」）

`hub/queue_offline.py::_dispatch_load` 在**每次 hub 进程首次读到该课**时把盘上 hold 的
`last_progress_at`/`touch_at` 抬到 `now - 300`（`HOLD_RESTORE_GRACE_SEC`），且只改内存。
⇒ 刚从盘上恢复的 hold：`progress_ago = 300.0`、`min(左进度, 左TTL) = min(600, 600) = 600.0`
—— 与现场读数逐位一致。而真打点（`PROGRESS_MIN_INTERVAL_SEC = 240`）不可能两次采样都停在 300.0。
后果：重启周期 < 600s 就能把陈旧 hold 永久抬在 `live` ⇒ busy 闸永不放行。

**修法**：派发记录多一个 `hold_restored_for_at`（代次水位，落盘）。只有 `hold.at` 比它更新
的**新一代接管**才吃宽限；吃过就写回抬升值和 `hold.at`。⚠ **不写 `updated_at`**：它是
`note_progress` 的落盘节流基准（60s），改它会把重启后的第一拍打点吞掉。

### A 的三条「卡住」（修的是行为，不是体积）

| # | 旧行为 | 后果 | 现在 |
|---|---|---|---|
| G1 | `_post` 异常 ⇒ `_reachable = False` | 一件数据没过去被读成「hub 不可达」，下一拍连 16B `/ping` 都不发 | 只作废**探活成功缓存**（`_probe_dirty`），下一拍立刻重探（≤20s）；`_reachable`/负缓存/`unreachable` 日志一字未动 |
| G2 | 第一个 `stop` 就 `break` | 积压 14 轮时每拍只赌第 1 轮，it69–it81 从未被 POST 过 | 失败续推下一轮，每拍最多吃 `MAX_FAILS_PER_PASS = 2` 次传输失败 |
| G3 | 失败走 `_throttled_log`（300s） | 6 次失败只看见 2 行（每 60s 一次阻塞，不是 15s） | 三触发：第 1 次 / 每 10 次 / 恢复时；每条带 `累计次数｜elapsed｜体字节` |

### 超时模型（纠错）

`urlopen(timeout=60)` = `socket.settimeout`：约束**每一次**连接/send/recv 的阻塞，**不是**
整请求墙钟预算 ⇒ 「体积 ÷ 60s = 需要速率」的推论作废（现场 322KB 也会挂，1.24MB 也可能过）。
现在：单件超时**按件缩放** `clamp(20s, bytes / 4000Bps, 60s)`；段末 `sync(budget_sec=…)`
把剩余预算传进去，起跑前判剩余量、并把单件超时**夹到剩余量**（下限 5s）⇒ 90s 的 flush
不会被执行成 4×60s（那会让 `deliver_proc._stop_child` 直接 `terminate()`）。

### 降级档（体量按「不可再生」排序）

带 `eval_rows` 的体（400 局 ≈ 920KB）传输失败 ⇒ 该轮进本会话 `_degraded`，并且：

* **下一拍只发** weights/opt/账本行（322KB）—— 那三件不可再生；
* 评估读数登记成一次重投（`owed_reposts` **落盘**，跨会话不丢）；
* 重投走的是 hub 既有的 `duplicate` 分支（`merge_eval_rows`）⇒ **零契约改动**，
  等价于 Q4「只发权重」档的自动化版本。

> 拆四件（`?parts=opt/metrics/eval`）**没做**：hub 的 `weights_json` 必填、按件记账与
> 同一 `it-NNN` 的单写者都要一起改（评审 P1-3），而降级档已经拿到同一收益的 80%。

### 读数面（判「这是哪一档」用，不是判决）

`OfflineDeliverer.status()` / 子进程状态文件新增 `last_body_kb` · `last_elapsed_sec` ·
`last_fail_kind`（`timeout|net|http`）· `fail_n` · `fail_for_sec` · `degraded` · `probe_dirty`。
判读：失败 elapsed ≈60s ⇒ 客户端 socket 超时；≈100s ⇒ Cloudflare 100s（524）；≈20s ⇒ 探活那档。

**落点**：`remote/offline_deliver.py`（失败/恢复/降级/预算）· `remote/deliver_ledger.py`（从
`offline_deliver` 搬出的 `delivered.json` 读/写/重置水位，LOC 预算）· `remote/deliver_worker.py`
（段末预算透传 + 状态面）· `hub/queue_offline.py` + `hub/task_pack.py`（一代一次宽限）·
`remote/offline_boot.py`（更正「hub 重启租约就消失」那句注释）。

## §110 下行腿的 `id` = **兑现凭据**：fire-and-forget 的 `p1` 广播**不应答**（2026-10-21，用户报障「ppo worker 日志里 WARN 刷屏」· 决策 `DECISIONS.md` §2026-10-21-goalnn-prefetch-p1-fire-and-forget）

**现场**（PPO worker 云机日志）：

```
[01:39:18] [worker] WARN 预取应答行没有 id（忽略）：{"id": null, "ok": true}
[01:39:18] [worker] WARN 预取应答行没有 id（忽略）：{"id": null, "ok": true}
[01:39:23] [worker] WARN 预取应答行没有 id（忽略）：{"id": null, "ok": true}
…
```

**根因**（父子两侧的协议错半拍，§108 搬下行腿时带进来的）：

* `id` 是父子之间的**兑现凭据**：父侧 `PayloadProcess._request` 给每条要等的命令编一个 `id`，
  子进程回一条 `@@pf@@ {"id": …}` 应答行，父侧按 `id` 派发（`_waiters` 表）。
* 但协议里**唯一**的 fire-and-forget 命令是 `p1`（P1 进出等待的广播，父侧挂在
  `bulk_sched.set_p1_observer` 上，**绝不能**在关键下载里等应答）⇒ 父侧 `note_p1` 发的命令
  **不带 `id`**。
* 子进程（`remote/payload_worker.py`）此前**每条命令都回** ⇒ `p1` 的回执 `id` 是 `null`
  ⇒ 父侧 `_on_reply` 按「协议坏了」**响亮** ⇒ 每次 P1 进出等待一条 WARN。
  一个 job 有 3~4 次 P1 传输（payload 下载 / blob init / blob opt / 结果回传）⇒ 每 job 6~8 条。

**决定**（两侧各守一半，协议写成一条硬约定）：

| 面 | 改动 |
|---|---|
| 子进程 `payload_worker._reply` | **只在命令带 `id` 时才写应答行**（`id` = 兑现凭据；无 `id` ⇒ fire-and-forget ⇒ 不回）。顺带省掉每次 P1 进出等待白醒父侧读者线程一次（这轮搬进程就是为了抢 GIL） |
| 父进程 `payload_proc._on_reply` | 无 `id` 的应答行**不是故障**（没有兑现凭据 ⇒ 没人等）⇒ **计数**（`status()["unclaimed"]`，版本错配的信号）**不刷屏**；`id` 不是整数才是真故障 ⇒ 仍 WARN |

**为什么不反过来「让父侧给 `p1` 编个 id」**（被否决的备选）：那样应答行会带着一个**没人等**的
`id` 回到父侧（靠「没人等 ⇒ 丢」那条分支兜住），子进程仍要为每条 fire-and-forget 命令
print+flush 一行 —— 协议上撒谎（明明不等却发凭据），且把噪声挪去别处而不是消掉。

**测试**：`tests/remote/test_prefetch_proc.py` 三条 —— ① P1 广播**一行日志都不许多**
（快层：假子进程逐字对齐真子进程「无 id 不回」+ 排序屏障）；② 无 `id` 的应答行 ⇒ 计数不刷屏，
而 `id` 不是整数仍**响亮**；③ **真子进程**那条（慢层）把 P1 广播钉在真链路上（改前红：
正是日志里那两条 WARN）。

## §109 `claim` 的客户端超时**撞在** hub 的控制台腿上：8s vs 8s（2026-10-20，用户指令「`e2e/test_auto_handoff_e2e.py::test_auto_loop_runs_the_claimable_batch_in_order` 在本机恒红 —— 修！」· 决策 `DECISIONS.md` §2026-10-20-goalnn-claim-timeout-outlives-console-leg）

**触发**：这条 e2e 在**本机**恒红（三门课只跑成第一门，`seen == ['e2e-off-first']`），上一刀
（§108）把它当环境问题记下（“沙箱丢回环包”）：环境只是**放大器**，真因是**超时撞车**。

**链**（每条都在日志里对得上时间戳）：

1. hub 的 `/offline/claim` **成功分支**在回 200 之前**同步**跑一次 `_ask_console_freshness`
   （`hub/offline.py`）——这是故意的（作废在本次响应返回前完成，云机随后取包拿不到旧包，竞态窗口
   被关掉），预算是 `hub/task_pack.py::TASK_PACK_TRIGGER_TIMEOUT_SEC` = **8s**。
2. 控制台**挂住**（不可达但 SYN 被丢弃的机器上就是整 8s；`ECONNREFUSED` 快的机器上只 ~2ms）
   ⇒ 这条 claim 应答实测 **8.0s** 才出门。
3. 云机侧 `claim_course` 的超时是 `PING_TIMEOUT` = **8.0** —— 与 hub 的预算**撞在同一个数上**。
   客户端恰好先到点：它只看到 `net`，按纪律（“训练永不因网络停摆”）**照旧跑、无租约**。
4. 而 hub 那一侧**已经把租约发出去了**（hold 落盘、`note_hold` 打完）——没人交还它。
   一拖一（按 worker）于是把本盘其余课全挡在 `busy` 上等 **900s**：循环第一拍跑完 `e2e-off-first`，
   后两门永远 409，`_run_auto` 收工时 `seen` 只有一门。

**为什么不能改成「hub 异步问控制台」**（被否决的备选）：claim 与随后取包之间那条竞态现在
是靠“响应返回前旧包已被作废”关掉的；挪到后台线程等于把它重新打开（云机拿到旧包 = 从旧起点
烧几十轮）。**要动的不是 hub，是客户端对「写」的超时预算。**

**决定**（`remote/offline_boot.py`）：

* 新增 `CLAIM_TIMEOUT = 30.0`（20s 余量留给同一分支里的包 `sha256`：几十~几百 MB 要真读一遍），
  `claim_course(timeout: float = CLAIM_TIMEOUT)`。**claim 是写**：超时 = 白丢一份已经发出的租约，
  所以它不能与只读探活（`PING_TIMEOUT`）同档。契约由
  `tests/common/test_offline_task_queue.py::test_claim_timeout_outlives_the_hub_console_leg` 钉住
  （两个常量都是对比量：hub 放宽控制台预算 / 客户端缩回探活档 → 该用例当场红）。
* e2e 侧**不再吃** `tests/conftest.py` 钉的死端口（`http://127.0.0.1:9`）：`_Hub` 缺省自带
  `_NoAutoHandoffConsole`（一律 404 = “控制台不在 / 太旧”的确定性降级）。理由：死端口快不快
  取决于主机的 TCP 行为（回 RST vs 丢 SYN），而这条腿就在 claim 的同步路径上 ——
  让墙钟依赖内核 = 让门禁看天气。实测：同一台机器上该用例从 25s（3×8s）回到 <1s。

**读数**：改前 `pytest e2e/test_auto_handoff_e2e.py` 1 红 13 绿；改后 **14/14 绿**（0 skip）；
全量 nn python gate **4781 passed / 2 skipped**。

**一般规则**（下次别再犯）：**写请求**（claim / heartbeat / release / result）的客户端超时必须
≥ 服务端在应答里**允许自己花掉**的时间（它自己的 console/子进程预算之和）——两个数字相等
= 100% 踩线，机器一忙就翻车；而且翻车的**代价不对称**（客户端以为没成、服务端已经成事）。
旧实现里 `_run_auto` 的分流表把 `net` 当“照旧跑”，于是这份不对称直接变成了 900s 的一拖一自锁。

## §108 PPO worker 的**下行腿**（预取 payload 下载 + 解包）也搬进子进程：`--prefetch-mode process` + `payload_proc`/`payload_worker`（2026-10-20，用户指令「把 PPO worker 的下行腿（payload 下载/预取解包）也搬进子进程」· `plan/ppo-worker-transfer-isolation.plan.md` §5 · 决策 `DECISIONS.md` §2026-10-20-goalnn-ppo-worker-downlink-isolation）

**触发**：§107 把**上行**（结果回传）搬出训练进程后，同一张账上还剩一条腿 —— **下行**。预取的
`peek`（控制面）+ `download_payload`（P2 bulk）+ `unpack_payload`（单线程 lzma，单份 300MB 级）
一直住在训练进程的后台线程里（`job_round._prefetch_fill`）。而它**刻意**与上一轮 PPO 重叠
（`remote/prefetch.py` 头部 §0：串行会把 GPU 饿死在传输上）—— 重叠的价值保留，代价是抢同一个
GIL / 同一颗核。搬走 = 重叠保持、竞争消失。

**形态**：

| 面 | 变化 |
|---|---|
| 子进程 | `remote/payload_worker.py`（新，L5）：stdin 收到命令（`init`/`fill`/`stopfill`/`take`/`drop`/`release`/`prune`/`p1`/`shutdown`）→ 跑**唯一实现** `job_round._prefetch_fill` + `PrefetchStore`（omit 协商/预取失败不是失败/staged 条数记账全部原样复用）→ stdout 写应答行 `@@pf@@ {json}` + 日志 |
| 父侧代理 | `remote/payload_proc.py`（新，L1）：`PayloadProcess` + 工厂 `make_prefetcher`（`process` / `thread` 两档）。`fill`/`stopfill` 按轮下发；`take`/`drop`/`release`/`prune` 走**请求-应答** |
| 接线 | `worker.py` 用 `make_prefetcher`；`--prefetch-mode` 两档；**缺省 `process`**（测试在 `tests/conftest.py` 钉 `NN_PREFETCH_MODE=thread`） |

**四条纪律**：

1. **暂存区单写者** = 子进程。父侧不许自己动 `work_dir/prefetch/<jid>/` —— 两个进程同时 `prune`
   会把刚下好的暂存删掉。`take` 是请求-应答：子进程从 `_items` 摘掉、进 `_handoff` 后才交回，
   所以父侧的 `rename`（在 `_ensure_payload` 里）与子进程的 prune **不可能夹住同一份**。
2. **字节形状走 base64**：未解包的命中项是整份 zip（3–10MB）。子进程写文件 + 父侧读取会引入
   「读一半被 prune 删」的竞态（= 莫名其妙的 miss）；管道搬运无竞态，代价（~10–30ms 解码，只在
   命中时）远小于它替下来的那次 300MB 解包。staged 形状照旧**只交路径**（`staged_dir`）。
3. **降级不恶化**：起不来 / 中途死 ⇒ **sticky 降级**到进程内 `PrefetchStore` + 填充线程
   （= 改造前的行为），响亮一行；`PayloadProcess.__getattr__` 把 `store`/`held`/`begin`/…**逐字**
   转发给进程内那份 ⇒ `job_round` 的旧分支一字不改就能接。降级时会清掉子进程留下的**无主暂存**
   （暂存是软持有，没有注册表 ⇒ 那些副本谁也拿不到）。
4. **跨进程 P1 协同**（最容易被漏掉的一条）：P2 的两条纪律（`_p1_waiting` 开工门禁 + `_preempt_at`
   当场打断）原本靠**同一个** `BulkScheduler` 实例。搬进程后，父侧的关键下载/回传（P1）与子侧的
   P2 不在一个进程 ⇒ 新增 `bulk_sched.set_p1_observer()` / `foreign_p1()`：父侧 `slot()` 的 P1
   进出各广播一次（`PayloadProcess.note_p1` → `{"op":"p1"}`），子侧按本进程 P1 的**同一口径**挡住
   新开工并打断在飞的那份。降级后 `note_p1` 是**空操作**（P2 已住回本进程，`slot()` 自己就是那套口径；
   再广播一次会把同一个 P1 记两次）。

**观测**：`PayloadProcess.status()` → `{mode, degraded, degrade_reason, pid, commands, alive}`；
`worker_loop` 退出时 `close()` 收子进程（否则一个会话漏一个 `python -m remote.payload_worker`）。

**测试**：`tests/remote/test_prefetch_proc.py` 14 例 —— 往返（`fill` 参数逐字到子进程 / staged 路径 /
zip base64 / 三个写动作都是请求）、降级（起不来 / 半路死 / `take` 超时按未命中）、跨进程 P1
（广播 + `BulkScheduler` 观察者接线 + 降级后空操作）、模式域（`thread` / env / 未知值）、收线幂等、
宿主接线（`worker_loop` 只下命令、**不起**进程内线程）、以及**一条真子进程**（boot→init→fill→stopfill→收线）。

## §107 PPO worker 的**传输腿也搬出训练进程**：`--result-upload process` + `upload_proc`/`upload_worker`（2026-10-20，用户指令「云机自主 worker 上网络传输进程与 PPO 进程已独立，ppo worker 也需要同样处理」· `plan/ppo-worker-transfer-isolation.plan.md` · 决策 `DECISIONS.md` §2026-10-20-goalnn-ppo-worker-transfer-isolation）

**触发（用户口径）**：自主 worker（`offline` 腿）的补传腿 2026-10-07 已经搬进独立子进程
（§69 / `plan/offline-deliver-isolation` §P1）——网络腿与 PPO 进程互不阻塞。**PPO worker**
（`remote/worker.py` 那条 pull 腿）的同一条腿**没有搬**：它的结果回传一直住训练进程的后台线程
（`remote/result_upload.py::ResultUploader`，`worker.py` 构造）。

**为什么这在账上就是同一个 bug 面**：同一个解释器里做 `json.dumps(result)`（线上体 ~1.6MB）+
`pack_result_v2`（gzip）+ HTTP，每一步都压在训练线程的 GIL / 核上 —— 与 §69 那次现场
（`x21-psh-b` 起 PPO 单步 `0.186 → 5.26 / 7.40 s`，墙钟 ≈ 40× 于编译+追踪+拷贝之和）逐字同源。

**落地（三条，缺一不可）**：

| 面 | 变化 |
|---|---|
| 子进程 | `remote/upload_worker.py`（新，L4）：stdin 每行一张票（`jid`/`base_url`/`token`/`result`/租约/身份）→ 调**唯一实现** `job_lifecycle.post_result`（退避/409/403 语义原样复用，不另写一套）→ stdout 写落定行 `@@upload@@ {json}` + 传输账。**stdin EOF = 父进程没了** ⇒ 手上那份发完即退出 0 |
| 父侧代理 | `remote/upload_proc.py`（新，L1）：`UploaderProcess`（与 `ResultUploader` **同接口** `UploaderLike`）+ 工厂 `make_uploader`。writer 线程写管道（`submit()` 零网络、零大块序列化），reader 线程转发日志 + 收落定行，`close()` 有界收线 |
| 接线 | `worker.py` 走 `make_uploader`；`--result-upload` 多一个 `process` 档；云机入口 `notebook_runtime.run_pull_worker` **显式开** `--result-upload process`（库缺省仍是 `async`，见下） |

**三条纪律（与线程模式逐条对齐）**：

1. **绝不丢**：`close()` 先 drain（有界）→ 关 stdin → 等余量 → 收线程 → **残票在父侧同步补发**
   （hub 侧 409/幂等兜底，重复投递不是事故，丢一份才是）；子进程半路死（OOM/被杀）走同一条路。
2. **响亮**：起不来 / 中途退出 / 降级各一行；**sticky 降级**到进程内线程（本段不再重试）——
   理由：票全在父侧内存里，重启子进程也得把它们重发一遍，而重发本来就是幂等 POST；降级到线程
   同样能发。代价（诚实记账）：降级那段回传重新与训练线程抢 GIL，所以它必须响。
3. **记账不撒谎**：真正 `POST` 的进程不是打 job 行的那个 ⇒ 子进程把 `(bytes, sec, wait, failed)`
   随落定行**交回父侧**（`wire._wire_take` 取走自己的桶），父侧 `job_lifecycle.record_upload_wire`
   重放进同一份每 job 账 ⇒ job 行的 `out=` / `overlap=` 与线程模式同义。
   ⚠ 这一跳必须住 `job_lifecycle`：`_wire_add` 一族在 `worker.py` 里**不许有调用点**
   （`test_job_lifecycle_split::test_request_family_has_no_call_site_in_worker_any_more`）。

**为什么库缺省仍是 `async`**：全仓 10+ 处 `monkeypatch.setattr(W, "post_result", …)` 是**进程内**接缝，
进程模式下真正 POST 的是子进程 ⇒ 缺省换档会让那批用例被迫起真子进程（慢且假红）。所以 `process`
是**入口显式开**的能力；`Remote worker` 的 CLI 缺省与面板/本地 worker 一行不改。

**已知边界（显式）**：

* **下行（payload/预取）仍在主进程**：预取与上一轮 PPO 重叠是**刻意设计**（`remote/prefetch.py` 头部），
  搬它要另立「暂存目录单写者」设计 —— 另案。
* **`_BULK` 调度器是各进程一份**：子进程里的 `post_result` 用自己那份（单请求无争用，退化为直发）；
  父侧的控制面（心跳/peek/claim）不再与回传共享通道排程。与 `deliver_worker` 同族取舍，写在这里防后人
  当成漏配。
* **降级/补发路径没有字节数**：同步补发只知道秒数不知道线上体字节 ⇒ 那一份 job 行的 `out=` 只剩秒数
  （或缺段）。诚实的账：这不是常态路径，且 `sync_fallback` 计数会把它露出来。

**门禁**：`tests/remote/test_result_upload_proc.py` 12 例（假子进程快层：往返/降级/半路死/收线补发/
wire 重放/模式域 + **一条**真子进程 + 真 HTTP 慢层）· 旧用例（`test_async_result_upload` /
`test_result_backup`）零改动仍绿 · nn gate **2551 passed**（余 2 条 `test_offline_deliver` 的
40s 耗时预算超限在**干净 HEAD** 上同样红 = 环境，非回归）· `bun run check` 绿 · mypy 714 源文件绿。

## §106 采样节点的**导入副作用**不许清扫工作目录：boot 收敛移入 `import.meta.main`（2026-10-20，用户报障「errors 页的错误该修的修」）

**症状（`/errors` 页 `selfNode` 那一行）**：`export-eval-game exited 1: … ENOENT: no such file or directory,
open 'tmp/dist-agent/weights-eval-350fc387cde7dc2a.json'`——同一拍 `s000/seed860007..860012` **七局 eval 全灭**。
文件是 16:22 一次 `x-kind=eval` 的 POST 亲手写下的（日志有 `switched -> 350fc387… (buckets=1)`），
17:50 却不见了；而 agent 内存桶仍指着它（`weightsOf` 命中了旧课程桶的同一 sha），所以 409 自愈没触发。

**根因（不是权重淘汰，是导入副作用）**：`tools/agent/sampler-agent.ts` **模块顶层**就跑 boot 收敛——
`fs.mkdirSync(WORK_DIR)` + `sweepWorkdir()`。而 `sweepWorkdir` 的「谁还在用」判据 = **本进程的内存桶**。
于是任何 import 本模块的进程（`bun run check` 里的 `tests/dist-agent.test.ts` / `tests/agent/*`、诊断工具）都带着
**空桶**去扫**真** `tmp/dist-agent` ⇒ `sweepWeightFilePlan` 认为所有权重都没人引用，每个 kind 只留最新
`KEEP=4` 份、其余删除。现场对账：17:51 与 18:06 两次文件消失，正好对应三条 commit 的 pre-commit 门禁时间。
文件被删掉后，正在服务的 agent 仍从内存桶返回该路径 ⇒ 子进程 `readFileSync(weightsPath)` ENOENT。
（同一类导入副作用还有 `AUTH_KEY = loadOrCreateAuthKey()`：会在 import 时往 `tools/agent/agent.auth` 写秘密。）

**修法**（`tools/agent/sampler-agent.ts`）：
- boot 收敛抽成 `sweepWorkdirAtBoot()`，**只**在 `import.meta.main` 里、`runInstanceGuard()` **之前**调用
  （锁文件住 `WORK_DIR`，目录得先存在）。`--help` / `--print-code-hash` 等诊断入口不再顺带扫盘。
- `AUTH_KEY` 改为惰性 `authKey()`（首个请求/探活用一次，行为不变）——import 不再写秘密文件。
- `WORK_DIR` 加 `SAMPLER_WORK_DIR` 重定向（同仓库 `BCITY_*` 惯例，**仅供单测**）：默认行为零变化。

**契约（`tests/agent/sampler-import-side-effects.test.ts`，2 例）**：子进程 `import` 本模块后，夹具目录里
**6 份**超过 KEEP 的权重必须原样全在；**缺失的工作目录不得被创建**。两例在旧实现上实测**红**
（删掉最旧 2 份 + 目录被创建），修后绿。

**代价与影响**：本文件在 `tools/agent/codehash-files.txt`（codeHash SSOT）内 ⇒ codeHash 变化，
**节点需 push + 升级/重启**才吃到修复；升级窗口内未升级节点仍会（被任意 import 本模块的进程）删权重，
属已知残留风险。

**被否方案**：① 把 `KEEP` 调大——只是把窗口拉长，机制未变；② `sweepWorkdir` 加文件锁 / pid 判活——
要新增跨进程协议，而「谁在服务」的事实已经由单实例锁给出，导入侧本来就不该扫；③ 只在 `NODE_ENV=test`
下跳过——依赖环境变量判定行为，别处 import（诊断脚本）照样中招。

**顺带核对（同一批 errors，已被既有修复覆盖，不动）**：`mask.npy (620,9)` / `file set mismatch
(extra=['a_hold.npy','lp_hold.npy'])` = v6 三层清单漏改（`d8e6ca92` + `2f40560e` 已修，`write_shard` 落可选文件 +
`validate_result` 白名单）；`INF … FAIL` / `失败=0` 假事件 = `d35e3529` 已修；`HTTP 530` / `i/o timeout` /
`AUTH FAIL`（回环） = 基础设施/历史行；旧 hub 的 `/admin/errors` 404 = 该端点已在 `hub/admin.py` 落地。

---

## §105 采样节点的「近 30 分钟产出」摘要行：窗口计算住 agent，日志只搬那一行（2026-10-18）

**报障**（用户原话）：「rollout.ipynb 及 sampler-agent 的 log 无法观察最近贡献情况，请持续统计
半小时滑动窗口产出，每十分钟打印一行」。

**为什么两个 log 都看不见**（各自的盲区正好互补成「没有近期产出信号」）：

- `tmp/sampler-agent.log` **故意不逐局打日志**（多 worker RL 采样下会刷爆），而 `/v1/status`
  的 `gamesDoneTotal` 是**开机以来累计**：早班攒的大数字掩盖当前停滞，agent 重启又把累计清零
  （数字掉下去 ≠ 变慢）。两件事都让「最近半小时」不可观测。
- `rollout.ipynb` / `rollout-node.log` 只有 keepalive（`alive (N min)`）与注册/重启事件，
  没有任何产出面。

**做法**（一行数字只有一个来源）：

- `tools/agent/output-window.ts`（纯逻辑，`tests/agent/output-window.test.ts` 15 例）：30 分钟事件环
  + 10 分钟节拍常量。口径与看板 `pool-history` 同判据：**`mode === 'eval'` 才是 eval，其余计
  rollout**（`kind` 是权重桶维度，历史上有 goal/intent，拿它分列会与看板对不上）；失败单列；
  轮次 = 窗口内 iterId 去重；速率分母 = `min(30min, 自本次启动)`、下限 1 分钟（开机 3 分钟就报
  「30 分钟 412 局」不公平，刚跑完一局报「120 局/分」也不公平）；环封顶 20k，触顶丢最旧一半并
  **诚实标注截断**，且截断锚点随窗口自然过期（不做永久脏标记）。
- `tools/agent/sampler-agent.ts`：两个完成出口（同步流式 / 异步 `/v1/result`）与两个失败出口各记
  一笔事件；每 10 分钟打一行
  `[sampler-agent] 近30min产出 games=…（rollout=… / eval=…） · x 局/分（…min） · 失败=… · 轮次=… ·
  在飞=… · 待取失败=… · 累计=…`。**同一串**挂到 `/v1/status.outputLine`（结构版 `output`）。
- `nn-training/remote/rollout_node.py`：监护循环按**墙钟**每 `OUTPUT_STATUS_EVERY_SEC = 600`s 读
  `/v1/status`，把 `outputLine` **原样**打印（`output_line()`），于是 notebook cell /
  `rollout-node.log` 与 `sampler-agent.log` 逐字相同、可直接对账。取不到 / 旧 agent ⇒
  `近30min产出 不可知（…）`——绝不拿累计数冒充 30 分钟窗口（静默错数比缺一行贵）。
  `_status` 与 `_ping` 分开且**绝不抛**：摘要是可丢的观测，不得让「摘要失败」被监护读成「节点不健康」；
  打印点放在 `time.sleep(10)` 之前，重启/重注册都不会把第一行推迟。

**证据**：`output-window.test.ts` 用假时钟拨 `OUTPUT_LINE_EVERY_MS`，断言 agent 日志**真的**出现那一
行（含刚记的产出）——只测纯函数正是「算对了但没人上屏」的原形态；`tests/remote/test_rollout_node.py`
钉 `output_line` 的搬运/不可知两态（全等）、`_status` 的鉴权与绝不抛、600s 节拍，以及
`emit_output_summary()`（监护循环每拍真正调用的入口）读一次 `/v1/status` 打一行。**没有**加源码文本
断言：文本断言计数护栏只许降不许升（`test_source_text_assert_budget.py`），接线改由入口级用例钉。

## §104 导出进程不许撤在线腿的活：撤销权闸（A）+ 等待侧认账本（B）+ status 与池同源（C）（2026-10-18，`plan/export-must-not-cancel-live-job.plan.md` · 决策 `DECISIONS.md` §2026-10-18-goalnn-export-must-not-cancel-live-job）

**事故**（2026-10-16 04:44–07:51，y5-hide）：一门课的在线腿发布了 PPO job，云机认领后失联；
06:17 一个「导出全离线任务包」进程（新 runId）构造 `TrainingLoop` ⇒ 跑 **M2 腿启动清理**
（`cancel_jobs_of_previous_runs`）⇒ 把上一 runId 的那份 pending 活判成残留、写 `job_cancelled`。
后果是三重的：**池**按账本净态算 ⇒ 那份活不可派；**`/jobs/{id}/status`** 按目录 + hub 内存算
⇒ 仍答 `pending`；**等待侧**只信 `/status`（M1 看门狗只认 404）⇒ 永远等下去（3h+）。

一句话根因：**job 只有一份账本，却有两套互不相同的推导；而「撤销权」没跟「派活权」绑定。**
修法不是加超时（那是第二条命），是三件各自独立的事：

### A 撤销权收口：不派活的进程不跑 M2 启动清理

- `trainer/dispatch_queue.dispatches_jobs(args)` = 「本进程会不会发布/等待远端 job」
  = **导出腿判据的唯一实现**。`TrainingLoop.__init__` 的 M2 块改成
  `if _job_root.exists() and dispatches_jobs(args)`；`trainer/once_shot.takes_course_lock`
  （「导出腿不取 per-course 锁」的既有读者）改为 `return dispatches_jobs(args)` ⇒ 两条闸从此
  是**同一个谓词**，新增只读/不派活的一次性腿时只改一处。
- 默认方向安全：serve 的 `course_args`、smoke、collect-only（更早返回）都不带 `export_bundle`
  ⇒ 清理照旧；`cancel_jobs_of_previous_runs` 本身**一字未改**（它被 M2 语义正确使用，
  错的是**调用资格**）。
- 语义（写进注释）：M2 的含义是「重启了就该从头再来」，只有会派活、会等回传的进程才配下这个
  判断；打包进程用自己的新 runId 把别人在等的活判成残留 = 撤销权越界。

### B 等待侧认账本：本地已撤就别等（且只对**该自愈的那一类**自愈）

- `_remote_ppo_lost`（`trainer/loop_remote_drive.py`）在 30s 节拍上**先**读本地账本净态：
  命中 ⇒ 与既有 lost **同一条收尾**（`_cancel_remote_job` + `_bump_remote_fail` + 丢会话 ⇒
  下一拍重发同 jid，连败预算仍是那一份 3 次 ABORT）。不设 `LOST_GRACE_SEC`：净态撤单是确定性
  事实，不是「hub 还没扫到」的秒级窗口。
- **判据必须是净态**（文件序最后一条 `job_pending|job_completed|job_cancelled`），不是
  `scan_jobs` 的「曾经终局」集合——后者只增不减，重发后会把同一份活一拍一撤，30s 一拍 ⇒
  ~90s 内 3 连败自伤停腿。
- **唯一的净态实现**：`worker/bc_ledger.job_net_event(jsonl_path, job_id) -> dict | None`
  （返回净态**行**，读者要的是同一口径下的全部事实：谁撤的、何时）。`remote/hub_client.cancel_job`
  的内联全文扫改用它（幂等门不变）；hub 侧热路径保留 `store_ledger.ledger_net_state`（增量缓存）。
  两份实现的对账用例 = `tests/hub/test_status_ledger_net.py::test_the_two_net_state_folders_agree`。
- **撤单来源白名单**：同一份账本有三类写者（M2 腿启动清理 / 控制台 M3 重发 / 人工
  `POST /admin/cancel-job` 与 `cancel_unsettled_jobs`）。只对第一类自愈——判据是 reason 前缀
  `remote.hub_client.M2_CANCEL_REASON_PREFIX`（常量与写它的地方同住一处，读者共用）。
  无差别自愈会**替操作员反悔**，且 `_cancel_remote_job` 顺带 `unfreeze_job` ⇒ 连人工/熔断冻结
  一起解。非自愈的那几类继续等，但 `/status` 现在会说 `cancelled`，`_wait_state_note` 每拍把
  「已撤单，等待无意义」喊出来，处置交控制台。

### C `/status` 与池同源：账本已撤 ⇒ `cancelled`

- `hub/store_ledger._ledger_net_state` **公共化**为 `ledger_net_state`（只改可见性，不改口径；
  `store_leases._claim_locked` 的即时闸对账与 `publish` 去重仍用它）；`hub/queue_claims`
  加同名转发（与 `job_role` / `job_kind` 同形状，不归本 hub 管 ⇒ `""`）。
- `hub/result._get_status` 新档位的顺序：`leased`（真有人在算，2026-10-03 裁决）→ `frozen`
  （带诊断与人工动作，更具体）→ **`cancelled`（账本净态）** → `pending`。只把今天答 `pending`
  的那一档换成真答案，既有 state 取值一个不变。
- 消费侧：`remote/hub_http._wait_state_note` 加 `cancelled` 一行；`wait_job` 收尾见 `cancelled`
  ⇒ 抛**可重试** `HubClientError`（与 M1 lost 同一条处置路：撤单 + 重发同 jid），**不**用
  `JobFailedError`（那会写 ABORT 停腿，与「这是我们自己撤的单」自相矛盾）。
- 契约同步：`hub/http_face.py` / `hub/result.py` / `remote/hub_http.py`（`JOB_ALIVE` 语义不变：
  200 即「hub 认识它」，判死归 B）/ `trainer/loop_remote_drive.py` 的 state 枚举都加 `cancelled`。

**否决**：① 等待加总超时——第二条命，且超时只能「放弃」不能「重发」；② 导出进程复用在线腿的
runId——`RUN_ID` 是进程级常量，为打包动它是全局行为变更；③ 清理前问 hub「这份活是不是别人在等」
——无此 API，等于为一个误伤造第二事实源；④ 导出腿走独立入口不构造 `TrainingLoop`——打包要复用
轮内计划/权重/预算，是重构级改动；⑤ 把 M2 搬去「首次 publish 那一刻」——清理时机是安全属性
（新腿开课前就该 reap 掉上一代目录），且 `__init__` 是「腿启动」的唯一确定点 ⇒ 取「加资格闸」；
⑥ B 对所有 `job_cancelled` 一视同仁——见上「白名单」。

**回归**：`tests/{trainer/test_ppo_watchdog,trainer/test_loop_park,trainer/test_course_enable_gate,worker/test_bc_ledger,hub/test_status_ledger_net,hub/test_poison_freeze,hub/test_hub_queue_split,remote/test_wait_starvation,remote/test_cancel_previous_runs}.py`。

## §103 云机错误的**回家路**：E3 复用既有 410 通道 + E4/E5 上报腿（2026-10-16，`plan/component-error-registry.plan.md` v3 §4.3-S3a/S3b · 决策 `DECISIONS.md` §2026-10-16-goalnn-component-error-registry · 控制台侧见 `docs/nn/console.md` §39）

云机的两类失败**只在云机**（本条目就是消灭这条形状）：

  * **E3**（push 云机的终局失败）：`worker_server` 只把 `error` 一行字回传（410 体），于是
    `remote/push_dispatch.py` 只好把 `fail.json.detail` 写成常量「hub push dispatch（hub 代发后取回）」
    —— traceback 永远留在云机，控制台只显示那一句话；
  * **E4/E5**（pull 的机器级停滞/瞬时失败、离线段失败）：**零出口**——只有云机本地日志，而日志随机器
    一起消失（2026-09-25 那次事故最难查的地方）。

### E3 —— 把现场塞回**已有**的 410 通道（**无新端点 / 无新凭据 / 无阻塞**）

纯加法三步 + hub 侧一处改读，**双向兼容**（新 410 体多一个字段：旧 hub 忽略、取不到就回退常量；
旧 worker 不带该字段：新 hub 同样回退）：

| # | 位置 | 改动 |
|---|---|---|
| ① | `worker_server.WorkerServerState.set_error` | 加形参 `detail: str = ""`，存进记录 |
| ② | `_execute_job` 的两个 except | 传 `common.text.exc_tail(e)`（截尾段：栈顶是 transport 样板） |
| ③ | `/job/{id}/result` 的 410 体 | 加 `fail_detail`（键在场、可空串；终局可重复读） |
| ④ | `remote/push_dispatch.push_failure_record` | `detail` 改读 `fb["fail_detail"]`（缺 ⇒ `PUSH_FAILURE_DETAIL_FALLBACK`） |

**为什么不新开一条上报腿**（评审 F7/F8 的正面回答）：`worker_server` 那条路径末尾紧接着
`state.kick()`，插一个同步 HTTP 就是往关键路径上加网络等待；而 push worker 手里**没有** hub 出站凭据
（它的出站方向是「等 hub 来取」）。走 410 通道 ⇒ 两个顾虑**根除**（不是缓释）。

### E4/E5 —— 新上报腿（形状**照抄** `worker-prefetch`）

```
POST /admin/worker-error          # ADMIN_WORKER_ERROR_PATH（common/protocol.py，紧挨 prefetch 常量）
Authorization: Bearer <与 job 面同一枚 token>
body: {worker, component, course?, job_id?, it?, severity?, reason, detail?, ts?}
  · 缺 `worker` 或缺 `reason` ⇒ 400（无归属/无原因的行没法渲染；HTTP 层与 mixin 都拦）
  · 体越界 WORKER_ERROR_BODY_MAX(64KB) ⇒ 413（复用 `_read_capped_body` 口径，不读进内存）
  · severity 只认 err/warn（其余归 warn）；reason ≤2000 / detail ≤4000（与 `_clip`、控制台同量）
读面：GET /admin/errors?since=<游标>   →   {errors: [...], cursor: <本拍最大 at>}
```

  * **hub 侧只是中继**：内存环（`_worker_errors`）+ 两条闸（`WORKER_ERROR_TTL_SEC = 120s` ·
    `WORKER_ERROR_RING_MAX = 200`）——权威账本只在控制台（`tmp/component-errors.jsonl`）。hub 的 import 面
    受纪律约束（顶层禁三方 import）而环是纯 stdlib；且「持久化」只该有一个地方管。hub 重启丢环内未拉走的
    条目是**显式接受**的代价（TTL 120s = 12 × 控制台 10s 拉取节拍，宽到一次拉取失败不会丢）。
  * **游标口径 = hub 的到达时钟 `at`**，不是上报方的事件钟 `ts`（跨机时钟不可比：拿 `ts` 当游标会让
    「钟快的机器」永远被过滤掉、「钟慢的」重复上屏）。`cursor` 由 hub 给、控制台原样回传（不从列表里自己取 max
    —— 那是第二条游标口径）。
  * **纯观测、不进任何判据**：`note_worker_error` / `worker_errors` 不碰租约、游标、可领取池（有契约回归用例）；
    刻意开在 `/admin/*` 下而不是 `/jobs/*`（那一族有租约/游标/首写语义）。**也不复用** `/jobs/{id}/fail`：
    那条腿是「首写胜出 + 只收确定性失败」，把瞬时错误塞进去会污染训练侧读到的那条失败原因。
  * **发送不阻塞**（`remote/error_report.py::report_error`）：daemon 线程 + 2s 超时 + **失败即丢**（不重试、
    不 join、不抛），调用点立即返回 ⇒ pull 轮询间隔与 `state.kick()` 时序零影响。失败时只在**云机日志**留一行
    （那是它的最后一站）。凭据来自两个上报者**本来就在轮询**的 hub 连接（`--hub-url` + token），push worker
    不在上报者之列（走 E3）⇒ 不需要任何新凭据。

| 上报点 | 位置 | severity | 为什么报 |
|---|---|---|---|
| pull 机器级停滞 | `remote/job_round.py` `UnreapableChildError` | warn | 子进程收不了尸；此前**只见于云机日志**（2026-09-25 事故） |
| pull 瞬时失败 | 同上 `RetryableError` | warn | 连发时是「这台机器有问题」的唯一信号（本机只看得到「活一直在回池」） |
| pull 兜底瞬态 | 同上 `except Exception` | warn | 兜底分支此前零出口 |
| 离线段失败 | `remote/run_loop.py` 的 `[run] 失败` | err | 段末摘要只报 `state`，失败原因彻底丢失 |

**明确不报**（F15；报成「错误」= 往列表里灌噪音，正是「错误常年有噪音 ⇒ 没人看」的成因）：
`JobCancelledError`（合法取消，注释明写零回传/零 fail）· `CodeChangedError`（热替换，设计内退出码 86）·
`ProtocolError`（**已走 E2**，push 侧见上表 E3，pull 侧进 `fail.json`）—— 三档都有守门用例（接上就红）。

### 落地与踩过的两个门禁

  * `remote/error_report.py` 是 **L0**（只 import `common.net_http` / `common.protocol` + stdlib），已登进
    `tests/helpers/remote_dag.py` 的层账；`exc_tail` 必须在 `except` 块内调用（它读 `sys.exc_info()`）。
  * 用例：`tests/hub/test_admin_worker_error.py`（400/413 · TTL/环上限 · `?since=` 增量 · **上报不动派发状态**）·
    `tests/remote/test_error_report.py`（键集/两档 severity/截断 · 真打到路径常量 · 真 hub 端到端落环 ·
    **慢 hub 1s 仍立即返回** · 失败即丢留一行 · 四处接线 + F15 守门）·
    `tests/remote/test_worker_server_error_detail.py`（410 体带现场 · 旧调用方键在场空串 · except 路径真的填 · hub 侧回退常量）。
  * **两个静态门禁当场咬了一口**（都值得记住）：① `test_no_sleep_as_sync.py` 要求每处 `time.sleep`
    带 `# sleep-ok: 轮询步长/夹具模拟`（写用例时漏标一处 ⇒ 红）；② `test_source_text_assert_budget.py`
    只许降不许升 —— 新增的 6 条「错误正文子串」判据当场超基线，改写成 `startswith(...)` / `==` 全等
    后回基线（**没有抬基线**：判据本来就该钉「以那儿开头/整串相等」，不是「里面恰好有这三个字母」）。

## §102 离线「无限轮」的**下一半**：段末自动滚（三态判据 + 回灌腿）+ J4 静态拒因前置（2026-10-16，`plan/offline-open-ended-iters-and-loud-export.plan.md` v2 §3.2/§3.4 · 评审 `plan/offline-open-ended-iters-and-loud-export.review-bf.md` 的 P0-1/P0-2/P0-3 + P1-2/P1-3/P1-4/P1-8 · 决策 `DECISIONS.md` §2026-10-16-goalnn-offline-segment-roll）

§97 让「课程无限」第一次**可表达**（`iters<=0` ⇒ 导一份 `open_ended=true` 的 500 轮开区间段），
但那时段末还是**半自动**：人得先把产物导回来、再点一次导出。本条目补上另外两半：

**① 契约表**（谁定终点 / 谁推进账本 / 谁触发出包 / 失败怎么停 —— 四件事各有唯一主人）：

| 环节 | 唯一主人 | 判据 / 落点 |
|---|---|---|
| 定终点 | **导出机**（本机账本） | `plan.start_it = 本机 last_it`（`loop_export` 传 `it-1`）、`end_it = start_it + 500`、`open_ended=true` |
| 推账本 | **回灌腿**（hub 已收 run → 本机） | `python -m remote.deliver_zip --from-run <hub 已收目录> --dest tmp/<课>/deliver`；幂等三判据见下 |
| 触发出包 | **hub**（段末事件） | `hub/offline._post_offline_result` → `_trigger_next_segment` → 控制台 `/api/autoOfflineHandoff` |
| 失败怎么停 | **J3**（§97 已落）+ **J4** | `export-status.json` 的 `at` 当窗口锚（已知失败不再重试）；静态拒因在**点击那一刻**判（不 spawn） |

**② 三态判据**（评审 P0-3；云机从**计划只读**取出，hub 不必解析计划）：

| 情形 | `seg_end_kind` | 段末含义 |
|---|---|---|
| 无限课（`open_ended`） | `open` | **段末** ⇒ 盖章 + 触发下一段 |
| 有限课本段**触及**预算（`end_it >= iters_total`） | `course` | **课末** ⇒ 只盖章、不发下一段 |
| 有限课本段**未触及**预算（`--run-iters N` 截短） | `segment` | 段末（§93 的人工续段路径今天也走这条） |
| 没跑到终点（`budget`/`failed`）或计划没有 `end_it` | `""` | 没有段末可言 |

v1 的「`end_it_reached` ∧ 非开区间 ⇒ 课末」会把第三格误判成课末（课当场被封死）——
那是这条判据存在的全部理由。判据是纯函数：`remote/plan_run._seg_end_kind`（云机侧）·
`hub/task_pack.pack_seg_end_kind`（hub 侧从包里 `plan.json` **反推**）·
`dashboard/src/server/bundles/import.ts::segmentNotCourseEnd`（控制台侧），三处同表。

**③ 盖章不动 + 事件驱动**（评审 P0-2）：`completed_pack_sha` 是「这份包别再发了」的**唯一**机制，
段末**照旧盖章**（`_end_seal_ok` 的 run_id/plan_sha 对账一字未动）；改的只是**触发的时机**：
段末事件**主动**请控制台出下一段（与 claim 无关 ⇒ 解掉「完成态把 claim 挡死、而重导要有 claim 才有需求」
的死循环）。反探针：第二个节点不得再领到同一份包（`completion_blocked` 断言在用例里）。

**④ 回灌腿**（评审 P0-1 定案①）：**上报 → 回灌 → 出包**三步的先后固定 ——
`autoOfflineHandoff` 里**先回灌、再判包**（回灌推进本机账本/权重之后，同一张规则表才从
「已有任务包，云机可直接取」命中到「包比权重旧 ⇒ 作废重导」）。
幂等三条：轮次目录**只补缺**（轮次是不可变快照）· 账本行按 `it` 去重（与人工导入同一张翻译表）·
「本机账本已到 ≥ 段末 ∧ 轮次已齐」⇒ 直接回 `imported:false`（不重复合并）。
取件源两个根都扫：`<traj>/deliver/<run_id>/`（hub 交付镜像）与 `<traj>/remote-jobs/offline/<run_id>/`
（补传原件）——同形状，取末轮号最大的那份；老快照子进程不认新键时由 ② 的包内反推兜住。

**⑤ T6 不再每段亮「已完成」**（评审 P1-3）：控制台转交 `run_complete` 的判据从
「`end_it_reached` ∧ run_id/末轮号对得上」收紧为「**且 `seg_end_kind` 不是 `open`/`segment`**」；
`""`（旧 hub/旧云机）= 不可知 ⇒ 按旧行为转交（真课末不得因版本错位静默少打一次横幅）。
段末另立一个读数（导入回执的 `segmentComplete` + 一句「本段完成（开区间段）——下一段由段末事件自动滚」）。

**⑥ J4 静态拒因前置**（评审 P1-4）：`exportGuard` 从「只看起点权重在不在」扩到读
`curricula/<课>.jsonc` 的 `iters`（`stack/courses.ts::declaredCourseIters`，★M4 删掉的那个读面按
D14 口径重建）与账本末轮（`lastCompletedIt`）：`剩余 = iters - last_completed`（**与 python 同一锚**：
启动期 `self._start_it` = `last_completed+1`、轮内 `it-1` = `last_completed`，写错就差一）——
`<=0` ⇒ 「没有剩余轮次」、`> 500` ⇒ 「> 硬上界」；`iters<=0`（无限）与不可知（课程文件读不到）**不判**。
另补 `--run-max-iters`（`worker/cli.py`）：`common/manifest.py` 的注释一直说「命令行可用它再降」，
而全仓没有这个 argparse —— 它**只能降不能抬**（0 = 硬上界），且控制台那份同名常量读 python 源对账。

**⑦ 真机没验的（诚实账）**：DoD-2/3/6 要一段真云机跑满才成立（本机三段无法造：`run_plan_job` 的
假训练跑不动 500 轮）。条目 32（`docs/nn.progress.md` §3.1）留着这条闭合判据；在此之前
「无限轮」的**代码面**已闭环，端到端仍按「未验」对待。

## §101 云机 **eval 腿**漏了读侧落地：400 局每局 `Unexpected identifier "BWD1"`（2026-10-16 用户报障 · 决策 `DECISIONS.md` §2026-10-16-goalnn-cloud-eval-lands-delta）

**用户报障**（2026-10-16，云机 `y5-back` it60）：`[eval-cloud]` 开评 400 局，逐局回退一次性
spawn 并报 `JSON Parse error: Unexpected identifier "BWD1"`，随即
`[serve-pool] 熔断：本轮停掉补位（fallback=23 ≥ 阈值23；served=0 spawned=94 killed=22）`
⇒ **整轮 0 读数**。同一份权重走 rollout 腿却一切正常（`serve_pool: served=190 … fallback=0`）。

### 事故链

离线段逐轮回传走 R1（int16 delta 容器 `BWD1`），hub 原样落位 ⇒ 产物里 `it-NNN/weights.json`
**就是容器**。现场日志自己的证词（`[run] [weights] 云机侧整份副本` 那一行）：整份 385 943 B，
而「store 本体保持 delta **145 737 B** 供 deliver 腿」。

两条腿的差别只有一行：

| 腿 | 装载前的处理 | 结果 |
|---|---|---|
| rollout | `plan_run.py:174` `weights_standard.standard_weights_copy(weights, ctx.store.root)` | ✅ |
| eval | `plan_handoff._eval_job_builder.build` 原样交出 `ctx.store.weights_path(it)` | ❌ 每局 rc=1 |

eval 那条路径一路没落地：`build` → `offline_eval.py:421` `wpath = Path(weights_path)` →
`:540` `run_local_eval_game(bun_bin, str(wpath), …)` → `tools/sim/export-eval-game.ts:1418`
`main()` ⇒ `JSON.parse` 撞魔数（每条重试日志里的 `export-eval-game.ts:1418:8`）。

⇒ 性质是 **§98「接线点（一处漏掉就是一条腿继续报 BWD1）」漏了第三条**：那张名单列了本机
trainer 各推权重点 + 云机 `download._resolve_weights` / `plan_run._run_iteration`，**没有 eval 腿**。

### 次生：`wver` 也算错了

`wver` = 权重**字节**的 sha256（`offline_eval.py:423-428`）。拿容器算 ⇒ 云机评的 W(it) 与本机/
节点评的同一 W(it) **配不上对**（本机 `eval_course_once.weight_key16` 是先落地再算）。现场同一轮
两个指纹：rollout `wver=22bb69c74abb…`（整份）vs eval `wver=e8aa57e46473…`（容器）——
`offline_eval` 模块头注承诺的「账本可配对」在离线段上就是被这一条破掉的。

### 定案（用户 2026-10-16 拍板：装配点落地）

1. **落地在装配点**：`_eval_job_builder._land_weights` 调
   `weights_standard.standard_weights_copy(raw, ctx.store.root)`——与 rollout 腿逐字同款，
   产物本体保持 delta（deliver 腿字节 / hub duplicate-conflict 判据 / 账本指纹全不动），
   整份只进旁路缓存 `<store>/.weights-standard/<sha16>.json`；scratch 拷走的是整份（/dev/shm）。
2. **落地必须早于算 `wver`**：`build` 返回的就是落地件 ⇒ `run_cloud_eval` 的 `sha256_file` 自然
   算在整份上，与本机/节点同源。
3. **缺基准 ⇒ 本轮不评**：`ProtocolError` 就地接住（记一行 `基准不在本机`），交回空路径，
   `run_cloud_eval` 按「权重不在盘上」早退。评估是旁路，不许把整段按死在这一格上。

**否决的备选**：① **在 `run_cloud_eval` 里落地**（消费点）—— 走 scratch 时 `path` 在 `/dev/shm`，
而 `delta_files.search_roots`（`delta_files.py:157-161`）只扫 `path.parent` / `path.parent.parent`
⇒ 基准根本扫不到 store，还得额外传 `extra_roots`，落地件也落回 `/tmp` 而不是 `/dev/shm`；
② **两处都加** —— 幂等（整份只读 4 字节）但同一件事写两份、日志两行，按「最小修复」否掉
（`run_cloud_eval` 的手动/测试直调入口因此**没有**兜底，这条是已知取舍）。

### 验证与遗留

* 用例（`tests/remote/test_offline_eval_wiring.py`）：容器 + 基准在位 ⇒ 交出去的是整份
  （`JSON.parse` 通得过）、`wver` ≠ 容器 sha、产物本体仍逐字节是 delta；容器 + 基准不在 ⇒
  空路径 + 一行 WARN。三文件 39 用例绿，`ruff`/`mypy` 绿（白名单 +1 `remote.weights_standard`，
  层号账本 `tests/test_remote_dag.py` 绿）。
* ⚠ **在跑的段不会自动吃到**：改的是云机侧 python，云机代码走 payload/code cache
  （现场 `code=cache 命中 8bb1f0d2246a…`）⇒ 要等换段/换机重新下发代码包。
* ⚠ **`wver` 变了**：云机此前按容器 sha 落账的行与新 `wver` 对不上 ⇒ 那几轮会重评一次
  （那些读数本来就是废的）。
* 未结（沿用 §98 末）：hub 侧名字仍按原样（`weights.json` 里装的是容器字节）；opt 那一半
  在云机链的落地（§99 未结②）；**全新机器接续离线段**的锚点形态（§98 未结③）。

## §100 回传 delta 的 **hub 侧就地落地**：口径反转 + `stage` 注入 + 只发整份的锚点（2026-10-15，用户口径改判 · 决策 `DECISIONS.md` §2026-10-15-goalnn-hub-lands-delta · 现场补落 `tools/hub_delta_sweep.py`）

§98/§99 把 delta 事故修在**读侧**，并且把「hub 收到就落地/改名」记成了**被否决的备选①**
（"hub 无责"）。本条是**口径反转**：用户 2026-10-15 下午改判 —— **delta 只活在「回传进程 + hub
落地器」之间**，hub 收到就地重建为整份，此后 hub 树里的一切（回传树 / 交付镜像 / 活动权重指针 /
归档 / 续跑锚点）都是整份，**派发侧永远只发整份**。读侧那两刀不撤（老树、人工导入的包、云机自己
的产物链仍会碰到容器），本刀让**新回传不再产生容器**。

### 用户口径（一句话）

> 只有 hub 和回传进程知道有 delta 这玩意儿。

落地 = 收到回传的压缩版后就地重建为整份，然后才记账/应答；云机已有就不传（既有
`init_weights_fp`/`opt_sha` 指纹 + 内容寻址 `blob_cache` 本来就在，与读侧那两刀同一套）。

### 实现（分层是硬约束，不是口味）

* **落地器**：新增 `hub/deltas.py`（**L2**）。`land_round(it_dir, …)`：按两态名字找件、只读 4 字节
  判形、`full` 零成本跳过、`landed` 调两个读侧落地器、`failed` **原件保留 + 响亮日志**（字节是这一轮
  唯一的证据）。`land_into_stage(raw_by_bytes, …)`：**受理路径**用 —— 先在 `tempfile.mkdtemp` 里
  落地（`it-NNN/` 那份是不可变快照，首写锁定 + 409 那套不许被覆盖），再走原有的幂等/冲突判据。
  两个落地器（`remote.weights_standard` / `opt_standard`，L1）**一律函数体内惰性 import**：hub-server
  的启动闭包不得拉 numpy/torch（`tests/remote/test_hub_import_graph.py`，2026-10-14 事故）。
* **注入而不是 import**：`hub/store_offline`（**L1 叶子**）新增参数
  `store_offline_artifact(body, …, stage=None)`；`stage` 由**接收边界**
  `hub/queue_resume.QueueResumeMixin.store_offline_artifact`（L3，补传受理的唯一漏斗）注入
  （`functools.partial(hub_deltas.land_into_stage, traj=<课目录>, course=…, log=_hub_log)`）。
  为什么不用更直观的「store 自己 import `hub.deltas`」：层号 = 拓扑秩（`tests/test_remote_dag.py`），
  L1 叶子 import L2 会把**整个 hub 栈顶高一层**（store→L3、queue_*→L4、http_face→L6、
  server→L8…），而「先重建、再记账」本来就是受理边界的职责。门面签名与 store 逐参数一致
  （`test_hub_queue_split` 的「只多一个 `course`」），`queue_peer` 的声明面同步
  （类型写 `Any`：声明面不许 import `hub.store_offline`）。
* **落盘名字跟着内容走**：整份 → `weights.json`/`opt.tar`，原件 → `weights.delta`/`opt.delta`
  （`remote.delta_files.named_for`，两版都留）；旧数据那种「名字说整份、身子是容器」的事不再产生。
  幂等/冲突判据一律比**整份**（同一轮的权威字节）；账本里 `weights_fp` = 回传原件，
  **`landed_fp` = hub 手上那份整份**（读方按「我能不能直接用」选地址）。
* **锚点只发整份**（`queue_resume.resume_anchor`）：还是容器的轮次**跳过并响亮记一行** —— 云机侧没有
  链（delta 只在「回传进程 + hub 落地器」之间），拿回去也解不开，反而会把容器写进产物目录；
  应答新增 `files: {weights, opt, row}` = 递出去的**实际文件名**（老 hub 没这个键 ⇒ 客户端按两个
  候选名各试一次）。`weights_fp` 改成**递出去那份文件的 sha** —— 原来读 `row.json` 里客户端自报的
  指纹（= **容器**的 sha），落地之后它就是过期的：客户端的「传输损坏」闸会拿它去比整份，
  当场把好锚点判成损坏。
* **共用判据**：`remote/delta_files.any_container_file(path)`（L0）—— 「是不是压缩版（任一族）」
  这一行原先在 `hub/deltas`/`hub/store_offline`/`remote/run_loop`(×2) 各写一遍，两份逐字节相同的
  `_is_*_delta_file` 被复用账本当场标成重复组；`hub/backfill_offline` 与 `queue_resume` 的「同轮齐全」
  一律走 `store_offline._round_is_complete`（两态名字都认），否则补做会「成功」但一轮也没补（静默）。
  `biz/course_archive.classify` 只认**字面量**两态名（biz = L1，零引用上层包面，
  `tests/test_layering.py`）—— 漂开的后果只是落回保守的「留」那一档，方向安全。

### 现场补落（`nn-training/tools/hub_delta_sweep.py`）

盘上那些**已经**落下的容器不会自愈。工具用**同一套落地器**补落（缺省 dry-run，`--apply` 才写，
**只落地不删**）：课程根指针 + 回传树/镜像的每个 `it-NNN/` + `nn-training/weights/<课>/*.json`
（归档是控制台 evalA 的 iter 选择器扫的面）。缺基准 ⇒ 响亮报错 + 原件保留（原先「落不了才删掉那些
轮、退到更早的整份轮」只是**兜底**）。

`tmp/y5-term` 实测（2026-10-15 14:2x，dry-run 报 6 个可落地 / 0 缺基准 → `--apply`）：

```
tmp/y5-term/weights.json                                    BWD1 145737 → 385943 整份（+ weights.delta）
tmp/y5-term/remote-jobs/offline/<run>/it-237/weights.json   BWD1 145737 → 385943（+ weights.delta）
tmp/y5-term/remote-jobs/offline/<run>/it-237/opt.tar        BOD1 300945 → 604160（tar 成员 opt.pt）
tmp/y5-term/deliver/<run>/it-237/{weights.json,opt.tar}     同 {385943, 604160}
nn-training/weights/y5-term/y5-term.it237.<ts>.json         BWD1 145737 → 385943（+ .delta）
```

四份整份**逐字节相同**（sha `5741f71b65dc2207…`，42 组参数，`format=nn-weights-json`）；
`.delta` 兄弟逐字节等于原来的容器（回溯面）。hub 的 HTTP 面复核（旧进程）：
`GET /offline/resume/blob?course=y5-term&it=237&name=weights.json` 现在回的是 `{"format": "nn-weights-json"…`
（385 943 B），不再是 `BWD1`。

### 验证与未结

* 用例：`tests/hub/test_offline_backfeed.py` 新增一格（真 HTTP、进程内 hub）走完三态 ——
  ① 容器回传 ⇒ 回传树 `weights.json` 整份 + `weights.delta` 原件 + 活动指针/镜像整份 + 账本
  `weights_fp`/`landed_fp` 分开 + 锚点交回 `weights.json`；② **基准不在 hub 侧** ⇒ `failed`、原件保留、
  不写 `weights.json`；③ 那种轮次**不做锚点**。护栏同步：层号账本 `hub.deltas` = L2（`store_offline`
  仍 L1）· `test_hub_job_store_split` 的允许面 · `test_plan_handoff_split` 白名单（`remote.delta_files`）·
  `test_hub_queue_split` 的签名/活性/名字唯一性 · 新增 `tests/remote/test_delta_files.py`（魔数对账 /
  L0 只 import stdlib / 名字与形态 / 候选根顺序）。全量 python 门禁 `4491 passed`（ruff + mypy + e2e）。
* **未结**：① **在跑的 hub/trainer 要重启**才吃到本刀（现场两个进程起于 14:15 之前：pid 2332/24940
  起于 09:34）—— 重启前新回传仍按原样落容器，且锚点的 `weights_fp` 仍是 `row.json` 里的旧容器 sha
  （客户端会判「传输损坏」而弃用锚点）；重启走控制台/启动器，不裸 python；
  ② 归档里还有一份**落不了**的容器：`nn-training/weights/y5-hit2/y5-hit2.it1.20261014-143248.json`
  （`base_sha=961bacde…`，本机逐字节找不到；那门课早已不在 `tmp/`）—— 工具响亮报出并保持原样，
  删与否待人裁（本工具不删）；③ 客户端那道「传输损坏」闸依赖**新**锚点口径（`files` + 递出文件的 sha）。

### 评审加固（2026-10-15 晚，同一天的第二刀；决策 `DECISIONS.md` §2026-10-15-goalnn-delta-review-hardening）

暂存区复核时抓到的六处（都补了「先红后绿」的用例）：

| # | 形状 | 处置 |
|---|---|---|
| 1 | **幂等撞车**：`store_offline` 的命中判据挂着 `not weights.json.is_file()` ⇒ 旧数据（`.json` 里装容器）**同一份字节**重传判 `conflict 409`（客户端当硬拒 ⇒ 一轮正确产物永久出局） | 判据只认内容（`have == w_full or have == wj`）；命中时 `_heal_round` 把**形态没到位**的名字补上（落地失败只剩 `.delta`、旧数据容器占着 `.json`）——那轮从此能当锚点，原件照旧旁存 `.delta` |
| 2 | **重入误报损坏**：读侧落地**就地**改写 `job_dir/init_weights.json`，而 `init_weights_fp` 仍是容器的 sha ⇒ 同一个 job 目录第二次进来 W0 必判「不符 —— 作废改走 blob」（删掉可用整份、重走一趟网） | 新增 `download._is_landed_twin`（旁存 `.delta` 的 sha == fp ⇒ 那是我们自己落的），W0 命中即用 |
| 3 | **opt 防环是死代码**：`_landed_bytes_for → _base_tar_bytes` 这条环从不传 `depth`/`seen`（`seen` 只出现在形参里）⇒ `_MAX_CHAIN` 不可达、真成环抛 `RecursionError`（调用方的 `except ProtocolError` 拦不住） | 两个计数器真的传下去（与 weights 那半边同口径）⇒ 成环 ⇒ `ProtocolError` 成环拒收 |
| 4 | **旁路缓存不在候选面**：`.weights-standard/*.json`（`standard_weights_copy` 写的落地件）扫不到 ⇒ 每轮把整条 delta 链重算一遍；链根被清理策略删掉（`biz/course_archive` 对 offline 轮转存后删）时整条解不出来 | 两个落地器的搜索面各加一格（`.weights-standard/*.json` / `.opt-standard/*.tar`） |
| 5 | **声明一个拿不到的地址**：`plan_run` 在 `landed_opt_sha` 返空时退回 `ctx.last_opt_sha`（= 上一个调用写下的**回传出去那份 delta 自己的 sha**） | 不退回；找不到基准 ⇒ WARN + 本段按无动量跑（与 `plan_handoff._stored_opt_sha` 同口径：动量是可选件，不让整段死在 init） |
| 6 | 零碎：`land_round` 的 `note` 被覆盖（两件都失败只留最后一件）· 注释与实现相反（`common/protocol.py` 曾称白名单按 `variants` 展开 / `it` 不限锚点）· `delta_files` 头注释误述 import 面 · `_standard_bytes` 的死参 | 逐条改掉 |

**⚠ 一条有意的后果（写给下一个人）**：读侧落地接在**每轮入口**（`loop_round_steps.step_prepare_iter`
等），而它**没有 try/except** —— 盘上那份容器要是找不到基准（上一轮整份不在本机、归档也没有），
`ProtocolError` 会直接冒出 ⇒ **整段训练腿当场停**（不是降级跑一轮）。这是刻意的（响亮优先：拿错/猜
基准会产出形状对、数值错的权重）；修法是让基准回到候选根（上一轮整份 / 归档 / `tools/hub_delta_sweep.py`），
**不是**在入口吞掉异常。要降级的地方只有一处口径：未落地的 opt（动量）——见上表第 5 行。

用例增量：`test_weights_standard` / `test_opt_standard` 各加「旁路缓存是候选根」＋ opt 加「互为候选的
容器不递归到死」· `test_init_no_retransfer` 加「同一 job 目录第二次进来」· `test_offline_backfeed`
加「落地失败过的那轮重传要自愈」「旧数据同字节重传是 duplicate 不是 409」。

## §99 离线 delta 的 **opt 那一半**：读侧落地 + `opt.tar`/`opt.delta` 成对（2026-10-15，§98 的续刀 · 决策 `DECISIONS.md` §2026-10-15-goalnn-offline-opt-delta-readside）

§98 修的是**权重**那一半。同一条离线段（`kind=run`）的**动量**也是 delta 回传的（R3/M4，
`BOD1`，`remote/opt_delta`），而 §98 只把 `weights_standard` 接进了消费者 —— **opt 那一半当时
没修**，本条补上。现场取证（`tmp/y5-term/remote-jobs/offline/c2ad414cd2ced1dd/it-237/opt.tar`）：

* 头 4 字节 = `BOD1`、300 945 B、`base_sha=15bea9c1…`；喂给消费者（`common.fs.extract_tar_bytes`，
  即 `job_fs.unpack_opt_tar` 的唯一实现）当场 `ReadError: invalid header`（脚本 `tmp/_opt-probe.py`）；
* **基准就在本机**：`tmp/y5-term/it236/ppo_ckpt_remote.tar` 与两个 job 目录的 `blob.opt` 逐字节
  == `base_sha`（扫 3 407 个候选文件，命中 3 个）⇒ 是一格可落地的精确档；
* hub 侧**有**落地（`hub_client.verify_and_land` → `land_opt_delta`），但那是 **published 腿**的
  回传受理；**离线段没有**（hub 只做原样收发）⇒ 那台机器**自己下一轮**拿到的 init 就是容器，
  整轮死在 restore；而且 `manifest.opt_sha` 会指向**本机缓存里没有**的地址（`train_core` 只缓存
  了本机那份 f32 整份），离线腿没有下载通道 ⇒ 那一档更早死。

### 定案（与 §98 逐条同口径）

1. **读侧落地**：新增 `remote/opt_standard`（`BOD1` → 整份 tar）。**两版都留、用后缀区分**：
   整份 = `opt.tar`、容器 = `opt.delta`（同主名成对）；**转一次一直复用**（幂等，缓存键 = 容器
   sha16）；**基准只认逐字节精确命中**（内容寻址缓存 `blob_cache/<base_sha>` 是 O(1) 快路），
   找不到 ⇒ `ProtocolError`（带 `base_sha` 与两条修法）——拿错基准 = 动量悄悄走偏，比拒收危险。
2. **重建只有一份实现**：`opt_delta.rebuilt_opt_tar(container, base, *, out_dir)` —— hub 落地
   （`land_opt_delta`，base 从上一轮 landed 目录 load）与云机/本机读侧（base 从本机链上的整份
   tar 解出）**共用同一份**；差别只在「base 从哪来」。（抽之前两处各会演化出自己的重建。）
3. **声明什么就必须拿到什么**：`landed_opt_sha` = 落地 → **种子进内容寻址缓存** → 返回整份的
   sha。`train_core` 只认 `blob_cache/<sha>`，而离线段没有下载通道 ⇒ 不种子就等于声明一个拿不到
   的地址；种子过的那份又是**下一轮**落地基准的 O(1) 快路（链上一步，不用走全链）。
4. **两个命名口味**：`ensure_standard_opt`（本机就地：`.tar` 里装容器 ⇒ 容器旁存 `.delta`、
   `.tar` 就地变整份）· `standard_opt_copy`（产物口径：`<store>/it-N/opt.tar` **保持容器**——
   它就是 deliver 腿要发的字节，也是 hub 侧 duplicate/conflict 判据的输入——整份写旁路缓存
   `<store>/.opt-standard/<sha16>.tar`）。
5. **共用零件下沉**：`remote/delta_files`（**L0**）：魔数判形 / 兄弟名 / traj 认根 / 候选扫描。
   抽出来之前 `weights_standard` 与 `opt_standard` 各留一份逐字节相同的实现 ⇒ 复用账本当场
   14 → 18 组（`tools/reuse_audit.py`）——账本纪律是「抽到共用模块，别停在再抄一份」。

### 接线点（一处漏掉就是一条腿继续解不开）

* **本机/云机自己下一轮**：`plan_run._run_iteration` —— 产物里的 `it-N/opt.tar` 既是「上一轮的
  结果」也是「本轮的 init」⇒ `landed_opt_sha(...)` 落地 + 种子，`ctx.last_opt_sha` 声明的就是
  **整份**的地址（零字节日下传输）。
* **起点播种**：`plan_handoff._seed_opt_blob_cache`（副本/锚点里的那份可能是容器 ⇒ 先落地再算
  sha 与种子；「档位不符」那行 WARN 在这条路上是**正确**读数）· `_stored_opt_sha`（声明
  `landed_opt_sha`；本机链上找不到基准 ⇒ 记一行 + 置空 = 本段无动量，绝不幽灵声明）。
* **消费者界面**：`train_core` restore 段 —— `opt_init` 内联 / blob 解析出来的那份也可能是容器，
  装载前落地（基准优先 `blob_cache/<base_sha>`），找不到基准**响亮拒**（不许静默退回 warm-start）。

### 验证与遗留

* 现场复现→修复（**拷贝**，不动原文件；`tmp/_opt-verify.py`）：`BOD1` 300 945 B → 整份 604 160 B，
  `tarfile` 成员 `['opt.pt']`、`torch.load` 成功（42 组状态、`step=22752.0`、`lr=3e-4`）；产物本体
  逐字节不动（`sha cf3fe1b1d396…`，仍是容器）⇒ **消费者界面上从红转绿**。
* 用例：`tests/remote/test_opt_standard.py`（7 格：整份原样返回 · 产物口径本体不动 + 缓存复用 ·
  `.tar`/`.delta` 成对（含名字骗人时以内容为准）· `landed_opt_sha` 种子可解析且文件不在时置空 ·
  **链上一步**（第二轮基准 = 第一轮落地件）· 缺基准响亮拒且文件一字不动 · **修复前的复现**：
  容器解不开 / 落地件解得出）。护栏同步：层号账本 `tests/helpers/remote_dag.py`（`remote.delta_files`
  L0 / `remote.opt_standard` L1）· `test_plan_handoff_split` 白名单 · `test_train_core_split` 依赖闭集。
* **未结（下一刀）**：① hub 侧落位名字仍按原样（`weights.json`/`opt.tar` 里可能就是容器字节；
  hub 保持无责，要按后缀区分得让它读 manifest 的 `w_fmt`/`opt_fmt`）；② **全新机器接续离线段**
  的锚点形态（`resume_anchor` 给的是 hub 存的那份 delta ⇒ 换机首段需要先有整份，本机链上找不到
  基准时现在是响亮拒 + WARN）；③ 发布腿从「离线跑过的段」续跑时 `opt_init` 的动量来源
  （`_pack_opt_init` 在 hub 侧没有 ckpt 目录 ⇒ 倾向「无动量」而不是报错）。

## §98 离线 delta 权重的**读侧落地**：两版后缀 + 精确基准 + 不重传（2026-10-15，用户三条口径 · 决策 `DECISIONS.md` §2026-10-15-goalnn-offline-delta-readside）

**用户报障**（2026-10-15）：「sampler 节点 `JSON.parse` 报 `Unexpected identifier "BWD1"`」+
「ppo 云机已经持有完整版权重时，新一轮不要再从 hub 传一份 delta 给它（那本来就是它回传的）」。

### 事故链（现场取证：`tmp/y5-term`）

离线段（`kind=run`）逐轮回传走 R1：权重是 **int16 delta 容器**（`BWD1`，`remote/weights_delta`）。
**hub 无责**（它只做原样收发），但它把容器逐字节落进了四处 —— 而**本机消费者只认整份**
`nn-weights-json`：

| 落点 | 现场文件 |
|---|---|
| 活动权重指针 | `tmp/y5-term/weights.json` |
| hub 回传树 | `remote-jobs/offline/c2ad414cd2ced1dd/it-237/weights.json` |
| deliver 镜像 | `deliver/c2ad414cd2ced1dd/it-237/weights.json` |
| 逐轮归档 | `nn-training/weights/y5-term/y5-term.it237.20261015-091820.json` |

五份字节完全相同（sha `5826ea351d59b4a4`，`wfmt=delta-i16 scale=1.11e-5 items=42`,
`base_sha=d4b63457…`）。它的基准**在位**（= 本机 it236 的那份整份，`y5-term.it236.20261015-090931.json`
与 `remote-jobs/{0d35a1c3…,7252acab…}/blob.init` 逐字节一致）⇒ 这是一格**精确档**可落地的现场。

下游两处硬需求：`--weights init_weights.json`（rollout argv）与 `build_ppo` 读 arch ⇒ 容器一喂进
TS/引擎就是 `JSON.parse` 报 `BWD1`；云机下一轮的 `init`（= 产物里那份）同理。

### 定案（用户口径 → 实现）

1. **hub 不变；消费者自己判断**（读侧落地）：`remote/weights_standard.ensure_standard_weights(path)`
   —— 是容器就转回整份再使用，幂等（整份只读 4 字节魔数 ⇒ 稳态零额外 IO），**转一次一直复用**。
2. **两版都保留、用后缀区分**：整份 = `.json`、delta = `.delta`，**同目录同主名成对**
   （`weights.json` + `weights.delta`）。后缀只是名字，内容才是权威（按 `BWD1` 魔数判）。
   输入是 `.json` 而装着容器 ⇒ delta 先写兄弟 `.delta`、`.json` 就地改成整份（返回同一路径，
   既有读点零改动）；输入本就是 `.delta` ⇒ 整份写到兄弟 `.json` 并返回它，`.delta` 一字不动。
3. **基准只认精确命中**：`base_sha` 是内容地址 ⇒ 在候选根里逐字节找那一份：内容寻址缓存
   （`blob_cache/<sha>`，O(1)）、同目录兄弟（`.json`/`.delta`）、traj 树（`<traj>/it*/…`、
   `remote-jobs/*/blob.init`、回传树、deliver 镜像）、归档 `nn-training/weights/<课>/`、
   调用方给的额外根。候选**自己也是容器**时递归落地再比 sha（一条段从第 2 轮起就只有 delta，
   链根是唯一的那份整份）。找不到 ⇒ `ProtocolError`（打出 base_sha/找过的根/两条修法），
   **绝不猜基准**（落错 = 形状全对、数值全错，比拒绝危险）。
4. **已经持有就不再传**：生产者侧把**两形态都写进** `blob_cache` —— 整份（`_cache_produced_weights`
   既有）与**发出去的 delta**（`train_core` 新增一行，键 = `sha256(delta)`）。hub 下一轮/下一段
   manifest 的 `init_weights_fp` 无论指哪一份都命中本地缓存（`W1`，零字节），随后由读侧落地；
   云机**每轮 init 用自己产物链的落地件**（`standard_weights_copy`：整份写到旁路缓存
   `<store>/.weights-standard/<sha16>.json`，产物本体保持 delta ⇒ deliver 腿发的字节、hub 侧
   duplicate/conflict 判据、账本指纹**全都不变**）。

### 接线点（一处漏掉就是一条腿继续报 BWD1）

* 本机 trainer：每轮入口 `loop_round_steps.step_prepare_iter`（在 `_prepare_iter_dir` 算 wver
  **之前**）；各推权重点 `dispatch` / `eval_dispatch` / `queue_local.run_rollout` / `batch_runner`
  （`read_standard` = 落地 + 读字节）/ `eval_course_once.weight_key16`；`eval_a_once`（交给 TS
  runner 之前）；发布/导出 `loop_remote_job`（publish 前 + `verify_and_land` 前的 fencing 对账）/
  `loop_export`（包起点与 wver）。
* 云机/worker：`download._resolve_weights`（**五源返回前**统一落地 —— W0 payload / W1 cache /
  W2 preloaded / W3 下载 / R0 身份命中；传输账不动，落地是本机计算）· `plan_run._run_iteration`
  （本轮 init 取产物链的落地件）。
* 运输面：`train_core`（delta 也入本地缓存）· `hub/store_offline` 与 `remote/artifacts` 的归档根
  实现合并（reuse 账本曾报逐字节重复组 +1）。

### 验证与遗留

* 现场复现→修复（拷贝，不动原文件）：`BWD1` 145 737 B → 整份 385 943 B（`nn-weights-json`，42 张量，
  arch `student`）；`bun tools/bench-nn-infer.ts` 对 delta 原件报
  `SyntaxError: JSON Parse error: Unexpected identifier "BWD1"`（exit 1），对落地件 exit 0
  （`logits finite: true`）⇒ **消费者界面上从红转绿**。
* 用例：`tests/remote/test_weights_standard.py`（9 格：就地/旁存同名 `.delta`/`.delta` 输入/
  链式往返/缺基准响亮拒/归档根/traj 树/云机口味只转一次/**跨机链逐字节对账**）·
  `tests/remote/test_init_no_retransfer.py`（4 格：持有自己的 delta ⇒ 零传输且落地；持有整份 ⇒
  零传输；**反证**：没有本地副本时**会**走网络；payload 硬塞容器 ⇒ 用之前先落地）。
* **未结（下一刀）**：① hub 侧的名字仍按原样（其 `weights.json` 里装的是 delta 字节；hub 保持
  无责，要它也按后缀区分得让 hub 落位时读 manifest 的 `w_fmt`——那是 hub 行为变更，等人点头）；
  ② 云机 **opt 链**：`ctx.last_opt_sha` 指向的是容器（`_checkpoint` 存的是回传字节），而
  `blob_cache` / `_seed_opt_blob_cache` 的键是整份 ⇒ weights 这一半已通，opt 那一半要在
  `plan_run` / `plan_handoff` 同口径落地（下一刀）；③ **全新机器接续离线段**的锚点形态
  （`resume_anchor` 给的是 hub 存的那份 delta ⇒ 换机首段需要先有整份，或让锚点带落地档）。

## §97 离线包的**无限轮**与导出**成败**：开区间段 + `export-status.json`（2026-10-15，`plan/offline-open-ended-iters-and-loud-export.plan.md` v2 · 评审 `plan/offline-open-ended-iters-and-loud-export.review-bf.md`（含勘误） · 决策 `DECISIONS.md` §2026-10-15-goalnn-offline-open-ended-segment 与 §2026-10-15-goalnn-offline-export-status）

**用户报障**（2026-10-14，两条）：「hub 导出 y5-hit / y5-hit2 的任务包一直失败」→「y5-hit2 改成
`"iters": 2000` 还是失败！」。用户口径 = **「① 离线包应支持 iters 0（无限轮）；② 导出离线包失败
应响亮报错」**。同门课三次尝试、**四个**拒因（第三个是 `--run-iters` 的段长闸），共因是「把课程预算
`iters` 直接当成计划的**唯一**终点」。

### ① 无限轮 = 开区间段（J1，已落地）

`iters <= 0 = 无限` **不是新概念**：`worker/cli.py` 的 `--iters` help 原文就是
`0 = infinite (stop via --max-hours or Ctrl-C)`，`loop_lifecycle.py:372` 的
`while args.iters <= 0 or it < args.iters` 同一口径 —— 旧代码只是**导出侧不认**它。

定案：包变成**开区间段** —— `end_it = it + 段长`（段长 = `max_iters>0` ? `max_iters` : 硬上界 500）、
`plan.open_ended = true`，而 **`plan.iters_total` 保持 0 原值**（把它改写成段末，云机就会把**段末当课末**）。
三处导出闸放行（启动期 `loop_lifecycle.export_refusal` / 轮内 `loop_export._export_offline_bundle` /
`loop_round_steps` 的**段长**闸——第三条管的是 `--run-iters`，J1 之后**仍然有效**）。
硬上界 `RUN_MAX_ITERS_HARD_CAP=500` **值不动**，角色从「拒导闸」变成「段长」。

豁免**带收紧**：`open_ended` 只在 `iters_total <= 0` 时免查「`end_it` 不得越过课程预算」——否则
一份 `open_ended=true ∧ iters_total=2000 ∧ end_it=2500` 的（写错/伪造的）计划能越过课程预算。

⚠ **新键会改身份**：`plan_fp` / `plan_sha256` 是**规范化 JSON 的 sha（不排除任何字段）**⇒ 对**校验**
向后兼容（未知字段忽略），对**身份面不透明**。这正是段滚动要的「必换包」。有限模式的算术与包内容
**逐字节不变**。

现场读法：包内 `plan.json` 看到 `open_ended: true` + `iters_total: 0` ⇒ 本段是开区间段；
日志会出现 `[run_rl] 课程声明 iters<=0（无限）——导出**开区间段**：终点由段长定`。

### ② 导出成败的权威落点（J3，已落地）

**为什么要落到盘上**：控制台起导出是 **detached 子进程**（`dashboard/src/core/proc.ts` 的 `spawnBg`：`detached: true` `:45` + `proc.unref()` `:50`）
⇒ **拿不到退出码**；控制台重启后子进程仍在跑 ⇒ 内存状态不可靠。于是每一方都在演「成功」：
面板说「产物将落在 …」、hub 的自动交接拿 `ok:true`、hub 的触发账本只判 HTTP 码、束末告警只会说
`pending-export` —— 而失败证据只留在 `tmp/<课>/export-bundle.log` 的末行，**没有任何一方读它**
（代价：每次触发白烧一次 code-snapshot + 一次 `git push`）。

**落点与写点**（`tmp/<课>/export-status.json`）：

| 面 | 口径 |
|---|---|
| 落点 | **与包同目录**（python `Path(out).parent` ↔ TS `path.dirname(taskBundlePath(课))`）；名字/魔数逐字对账（`EXPORT_STATUS_NAME`/`EXPORT_STATUS_MAGIC` ↔ `taskBundleStatusFileName`/`taskBundleStatusMagic`） |
| 写点 | **进程退出层**（`trainer/run_rl.py` 的 `with export_status_guard(args):`）——**不是**包住那两处 `raise SystemExit`：轮内的 `ProtocolError` 要同轮重试 5 次（~150s）才退，包住 `raise` 会漏掉那条**真实**失败路径 |
| 写法 | 每次尝试**覆盖写** + 临时文件 + `replace`（末次即真值）；**成功也写**；写不下只降级（返回 `None`、不抛） |
| `reason` | **第一手**（那个进程手上的异常原文）；控制台读日志尾的 `tailFailureReason` 降为「找不到状态文件」（被 kill / OOM）时的兜底 |

**三态是全部要害**：`status === null`（没写过）= **不可知，不是成功**。读面：
`GET /api/taskBundleInfo` 的 5s 轮询多带 `statusLine` + `status`（不另起通道）；课程行上亮红徽标
「上次导出失败 · <原因>」；`POST /api/taskBundleStatus` 是**只读**动作（`READONLY_ACTIONS` +
`VIEW_ONLY_ACTIONS`）供 hub 问；导出回执从「产物将落在 …」改成「**成败待定**」。

**hub 侧：不再盲重试**。`poll_console_export_status()` 在**导包窗**里（云机每 ~60s 重试 claim 那条路）
**限频 60s** 问一次，且**只认「新」失败**（那份状态的 `at` 不早于我们上一次触发——否则它属于上一轮，
拿它归罪这一轮是栽赃）。已知失败 ⇒ `auto_handoff_decision` 直接回 **`failed`**，409 带
`give_up=true` + `export_failed=true` + **真因**，窗口 `TASK_BUNDLE_FAILURE_WINDOW_SEC=900`；
**窗口锚是那份状态的写入时刻（持久）**，不是进程内计数——触发账本会被 `reset_auto_handoff_triggers`
在「换主 ∨ 超窗」时清零，所以「3 次用完就 give_up」在时间轴上不成立，现场正是这么演成「一直在失败」的。
**不可知不是失败**：控制台不可达 / 旧版本 ⇒ 结论一字不变。

**现场四步读法**（人问「这门课的包到底怎么了」时）：
1. 面板课程行：红徽标「上次导出失败 · <原因>」⇒ 看 `<原因>`；没徽标但也没包 ⇒ 看 `tmp/<课>/export-status.json`
   在不在（**不在 = 不可知**：还没跑完 / 被 kill / 旧版本）；
2. 那份 JSON 的 `ok` / `exit_code` / `reason` / `iters` / `run_iters`：`ok:false` 就是**导出进程自己
   写的失败原因**（不是猜的）；
3. 日志 `tmp/<课>/export-bundle.log` 末行（`tailFailureReason` 的兜底口径）；
4. hub 侧：`/offline/claim` 的 409 正文 `trigger_note` / `export_failed` ——**云机看到的就是这一行**。

**守卫**：`tests/worker/test_plan.py`（开区间段 / 有限模式逐字节不变 / 豁免收紧三档）·
`tests/trainer/test_offline_leg_retired.py`（三处导出闸放行）· `tests/trainer/test_loop_export_split.py`
（轮内闸）· `tests/remote/test_export_status.py`（写面 / 三态 / 覆盖写）·
`dashboard/tests/auto-offline-handoff.test.ts`（hub 限频 60s + 只认新失败 + 不可知不是失败）。

### 尚未落地（另一半，见 plan §4 的 B/D 腿）

- **J2（段末自动滚）**：段末判据必须是**三态**（无限 / 有限且触及预算 / 有限部分段），不是
  「`end_it_reached ∧ not open_ended`」；盖章**照旧**（`completed_pack_sha` 是「这份包别再发了」的唯一机制），
  由**事件驱动**出下一段。**承重腿 = 回灌**（下一段的 `plan.start_it` 只能等于**导出机**的 `last_it`，
  而本机账本今天只有**人手动「导入产物」**一条前进通道）。在此之前「无限轮」是**半自动**：段末仍需
  人导入产物 + 重新导出。
- **J4（静态拒因前置）**：把「无剩余轮次 / 轮数 > 硬上界」这类不需要真导出就能判的门搬到控制台侧
  （点下去那一刻就拒，不 spawn、不烧 code-snapshot、不 push）。依赖 J1（已满足），但要先重建 ★M4 删掉的
  `declaredCourseIters()`（D14 口径）。

### 诚实账

- 比 `run_training` 更早的启动期拒因（课程未开课 / `--course` 与 CLI 冲突）**不进**状态文件 —— 那条路
  靠 `tailFailureReason` 读日志尾兜底；被 SIGKILL/OOM 的导出不会写；状态文件是**最后一次尝试**的事实
  （反复失败只留最后一条原因）。
- 评审 P0-4 的「落点写错」那条**是错的**（实测 `LOG_DIR = REPO_ROOT/tmp` ⇒ `courseLogDir(课)` 就是
  `tmp/<课>/`，v1 原稿本来就对）；勘误已追加进评审文件末节。
- **顺手修了一处既有红**：`test/auto-offline-handoff` 的「排除表与 `pack_code_zip` 对账」用写死的
  `py.slice(i, i + 3000)` 窗口，`eb26884b` 把 docstring 加长后排除名单已在窗口外 ⇒ **HEAD 上那条用例
  本来就是红的**（与本次改动无关）。改成「整个函数体」，覆盖面只增不减。

## §96 staged 预取搬入必须抬 mtime：`prune_job_dirs` 把**正在处理**的 job 目录删了自己（2026-10-15，真机事故 · 用户报障）

**现象**（aistudio 云机 worker）：同一个 job 反复
`FAILED: FileNotFoundError: [Errno 2] No such file or directory: '/tmp/remote-worker/<jid>/init_weights.json' — will re-poll (idempotent)`，
每 ~4 分钟一次、同一 jid 三次（07:16 / 07:19 / 07:24），永不收敛——形状与 §4 毒包事故同型：
**状态决定性失败落进瞬态分支**（`job_round.py` 的 `except Exception` ⇒ 回池 ⇒ 再被预取同一份）。

**根因**：`_adopt_staged` 搬入预取产物用 `staged.rename(job_dir)`，而 **rename 不刷新被移动目录的 mtime**
（= `prefetch._unpack_into` 里 `tmp.rename(d / "shards")` 那一刻）；紧跟的
`prune_job_dirs(work_dir, JOB_DIR_KEEP)` 按 mtime 丢 `dirs[keep:]`，而工作区里**别的** job 目录的 mtime
都被收尾写入抬高过（`_persist_result` 落 `<job_dir>/_result.json`，`worker.run_job` 尾部）
⇒ **当前这份正在处理的目录反而最旧，被自己当场删掉**。随后 `_resolve_weights` 写
`job_dir/init_weights.json` 时父目录已不存在 ⇒ `FileNotFoundError`（报错路径正是文件本身，`Path.write_bytes` 形态）。

**为什么难发现**：删是静默的——`_adopt_staged` 照常返回 `landed`、`_scan_shard_dirs` 对不存在的目录返回 `[]`
（`shard_dirs` 变 0 无人吭声），失败在**下一段**（写权重）才响亮，而那一层又被归成瞬态。
触发条件 =「预取 → claim 的间隔里另外两个 job 目录被用过」：实测出事那份间隔 53s/53s/87s，
而健康命中只有 1–3s（乱序派发 / 降级后重领）。

**两条落地路径的唯一差别**：字节路径 `job_dir.mkdir(parents=True)` ⇒ mtime = now，永不中招；
staged 路径 mtime 停在预取时刻 ⇒ 中招。

**修法**：`_adopt_staged` 在 `rename` 之后、`prune_job_dirs` 之前 `_touch(job_dir)`（`remote/download.py`，一行）；
并把「保序键是 mtime ⇒ 调用方搬入/复用一个 job 目录后必须让它 mtime = now」写进 `job_fs.prune_job_dirs` 的 docstring（调用方契约）。
回归：`tests/remote/test_download_split.py::test_staged_adopt_refreshes_mtime_so_prune_cannot_evict_the_current_job_dir`
（造两个 mtime=now 的 job 目录 + 一个 mtime 停在 10 分钟前的 staged 目录 ⇒ 断言搬入后本目录仍存活）。

**被否决的备选**：用户问「预取时直接解压到目标目录行不行」——**不行，而且修不掉这个 bug**（mtime 还是解包那一刻）。
另有三条不可替代的理由：① `job_dir` 的**名字本身是契约**（`_scan_shard_dirs` 扫它的直接子目录、
rollout argv 是相对它的 `--weights init_weights.json`）⇒ 半成品必须靠原子 rename 才不可见；
② 预取是**无租约的软持有候选**（peek 无副作用、可被抢占/丢弃），未认领的候选直解就会留下孤儿 job 目录，
把 `JOB_DIR_KEEP=2` 的 `_result.json` 幂等窗口挤爆（2026-09-17 `blob_cache` 事故的同型）；
③ `_ensure_payload` 的「清场在解包之前」是唯一清场点，绕开它 = 两条落地路径各有一个「谁清 job 目录」的答案。

## §95 离线段的两条命：本地盘优先的产物根 + 网络盘 `backup/` 备份抽屉与恢复腿（2026-10-14，`plan/offline-local-disk-first.plan.md` · 决策 `DECISIONS.md` §2026-10-14-goalnn-offline-local-disk-first{-b,-c,-d}）

**触发**：云机自主 worker `y5-hit` 02:48:49 → 02:51:08 **卡 139s**（整轮零日志、cpu 只 +0.91s）：
`_layout()` 里那条「网络盘测速探针」+ eval 腿的五处裸调用把训练主循环按在坏挂载点上。修法分四批落地
（A 腿删探针 / eval 包上界 + `submit` 后移 → B 腿两个根 + 恢复腿 → C 腿备份写方 + 段末交付面 →
B2 持久面容量判据），设计正文在 plan，本节只留**运维读法**（= §81 的离线版）。

### 落点与常态读数（一段跑完，网络盘上应该有什么）

| 面 | 落点 | 常态（补传全成功） |
|---|---|---|
| scratch 热数据（TS 树 / 逐局 shard / 权重副本） | `/dev/shm` > `/tmp`（都是本地介质；`NN_ROLLOUT_SCRATCH=off` = 强制回退档） | 本地盘 |
| 产物根（`it-NNN/` · `metrics.jsonl` · `state.json` · `plan.json` · `manifest.json` · `artifacts.zip`） | `/tmp/battle2-offline[-<课>]`（`NN_LOCAL_ROOT` / `CFG.local_root` 覆盖） | 本地盘 |
| 下载缓存 / job 目录 / 任务包 / `hub.token` | `<download_dir>/battle-offline/<课>`（= 网络侧根，**不搬**） | 只在取包与首拷 TS 树时被碰 |
| 备份抽屉 | `<网络产物根>/backup/`（`it-NNN/` + 三件锚点 + `artifacts.zip`） | **连目录都不存在** |

一段的日志里该出现：`产物根: …（本地盘）｜网络侧只作备份/交付面: …` · 逐轮
`落点=本地:<path>｜建布局 x.xxs` · `[eval-cloud] itN 落点=…｜建布局 x.xxs` · （只在有欠账时）
`备份=N 轮待投（本轮新写 …｜字节 …｜失败 …）`。**不该**再出现：`probe_probe=`（探针已删）、
以及任何**没有上界**的网络盘等待（rollout 腿装 TS 树仍是**有界**的 `SCAN_CEILING_SEC`=60s）。

### 判据与三条纪律（为什么这样切）

* **续跑真值 = hub 已收轮次 ∪ 网络盘 `backup/`**（`ArtifactStore` 文档头的口径）。本地盘只有
  容器生命周期（用户口径接受「机器挂了产出全丢」）⇒ 产物落本地**必须**配恢复腿，否则是静默删掉续跑能力。
* **备份判据 = `pending()`**（磁盘上有、`delivered.json` 账本里没有）= 「回传失败」的**持久化**定义，
  不引入新状态源。时机 = 每轮观测 + 段末 `close()` 强制 sweep；**进程模式由父侧扫**
  （子进程可能是导出那一刻的老快照，新键它不认 ⇒ 会静默不备）。
* **对账才叫幂等**（C3）：抽屉里同一轮**字节一致** ⇒ 跳过；不一致（本机这一轮被重跑过）⇒ 撤掉重装。
  对账两件 = `weights.json` **+** `opt.tar`（后者是恢复后接着跑的 Adam 动量）；只判「存在」会让旧字节
  永久留在抽屉里，而恢复腿会把它当成「这一轮」铺回去（看起来完全正常）。
* **开段前的容量判据**（B2）：`free(本地根所在设备) ≥ 4MB/轮 × 轮数（`CFG.max_iters`，取不到 = 100）× 1.5`；
  不过 ⇒ 回落网络侧产物根 + 一行带 `free=…MB < need=…MB` 的成因（拍板-2 的响亮口径）。
  ⚠ **轮内峰值没有并进这条判据**（如实记）：那一项要 spec/槽位/批数，只有 rollout 腿求得到
  （`worker/iter_rollout._round_need_bytes`），由 scratch 自己的容量闸按候选盘算；两条腿共用 `/tmp` 时
  两者相加，而「合起来超了」由下一条兜。
* **段中盘满响亮**（DoD-14）：`remote/plan_run._checkpoint` 把产物写的 `OSError` 转成 `ProtocolError`
  （非零退出 + 一行 `[run] 失败`，**不会**走到 `finalize` 的成功口径），日志给 `产物根=<path>` 与换根修法。
  `state.json` 仍是上一轮的 `last_it`（写序是「先产物后状态」）⇒ 续跑锚点照样成立。
* **交付面两条读面都跟产物根走**：段末 `package_deliverable` **只在**（有欠账 / 无 hub / 人显式给了
  `CFG.download_dir`）时落交付档；中途 `package_partial`（notebook cell）读本地根、落 `download_dir`
  （人点了才付这块钱）。
* **不共享 `common/scratch.install_tree`**（C3 的形态变更，理由）：抽屉会被 `it-*` 视图扫
  （`install_backup` 的 `glob("it-*")`），而 `install_tree` 的临时目录名是 `<name>.tmp-<pid>` —— 一个
  崩过之后留下的 `it-005.tmp-1234` 会被当成一个**轮次**恢复；抽屉侧因此用自己的 `.` 前缀临时名。
  恢复腿住在 standalone 兄弟文件里（拿不到 `common/`），也只能自带原语。

### 现场怎么判断「这一段怎么了」

1. 网络侧目录**不存在** ⇒ 补传全成功：产物在本地根，交付档没打（日志里有那行说明）。
2. 网络侧只有 `backup/` ⇒ 有轮次没送出去：`ls backup/it-*` 就是欠账清单；抽屉自己是一份
   **能反向恢复**的产物（三件锚点 + `artifacts.zip`）。
3. 本地根空、而 `backup/` 三件齐 ⇒ 下个会话开段时自动 `从网络盘备份恢复 itN`（本地**非空绝不覆盖**）。
4. `WARN: 产物落盘失败（…）…产物根=<path>` ⇒ 段中盘满：换 `NN_LOCAL_ROOT` / `--artifacts` 指大盘重开，
   hub 已收轮次不受影响（续跑锚点 = 上一轮）。

### 诚实账（未取证项，别当成已证）

* 「`/tmp` 在 Kaggle 上是**本地介质**」仍是**承重假设**：要真机读数（`落点=` 与首轮 `建布局` 耗时）才能定案。
  本段位**不由 agent 跑训练腿**，读数交用户（plan §5 末段）。
* `ARTIFACT_BYTES_PER_ROUND`（4MB/轮 = 每轮上行实测 760,658 B 的 ~4×）是**地板估算**，真机取证后按读数改常量。
* 备份**不抗网络盘本身挂掉**：它跑在补传线程里、逐件 `call_bounded(DRAIN_CEILING_SEC)` 有界、失败只 WARN；
  那一段的出路退回「人登机器搬」。

**守卫**：`tests/remote/test_offline_deliver.py`（抽屉写方 + 对账幂等）· `tests/remote/test_offline_deliver_proc.py`
（父侧扫）· `tests/remote/test_offline_local_first.py`（两个根 / 恢复腿 / 容量回落）·
`tests/remote/test_offline_boot.py`（段末交付面三档）· `tests/remote/test_run_loop.py`（段中盘满响亮）。

---

## §94 wire-diet 两档读数：`exact` / `identity` 怎么看（2026-10-14，`plan/wire-diet.plan.md` §12/§13 · 决策 `DECISIONS.md` §2026-10-14-goalnn-wire-diet-m3-weights-delta 与 §2026-10-14-goalnn-wire-diet-m4-hub-torch）

R3（opt delta，§12）与 R1（权重 delta，§13）落地后，**回传字节可降质、本机权威副本不降质**；两条腿的
落盘产物都是 hub 侧的**重建值**（⇒ 权威字节 = 重建产物，下一轮的 `opt_sha`/`init_weights_fp` 由它算）。
hub 每次都以**自己那份 landed 基准**重建 ⇒ 量化误差**不累积**（`B_n = B_{n-1} + Q(A_n − A_{n-1})`）。

**形态位（缺键 = 旧形态，逐字节旧行为）**：发布端写 `manifest.w_fmt=delta-i16` / `manifest.opt_fmt=delta-f16`
（仅在真的有 init/opt 字节、且 `--wire-diet` 打开时）；worker 与 hub 都只走唯一口径
`common.wire_codec.fmt_bit`（命中才认新形态）。容器自带魔数（`BWD1` / `BOD1`）⇒ 旧端拿到容器先撞魔数，
不会把 delta 当权重/opt 落盘。

**两档判别**：容器头里的 `base_sha`（只读头，`common.wire_codec.container_base_sha`）= worker **实际
载入**的那份基准的 sha256。落地时各打一行：

```
weights delta 落地：base_sha=exact|identity 档（容器 <12hex>… / 本机 <12hex>…）
opt delta 落地：base_sha=exact|identity 档（容器 <12hex>… / 本机 <12hex>…）
```

| 档 | 读法 | hub 能不能对账 | 偏差量级 |
|---|---|---|---|
| **exact** | 容器 `base_sha` == hub 本机那条字节的 sha（`init_weights_fp` / 上一轮 landed `opt`） | 能：`apply_*_delta(expect_base_sha=…)` 逐字节对账，不符即拒 | 一轮量化误差（权重相对 RMS 1.44e-4；opt 实测 max 5.43e-5） |
| **identity** | 不等：worker 用**自己那条链**的副本当基准（M0 身份映射命中 ⇒ `_resolve_weights` 的本地源；§92） | 不能：只能靠身份闸 + 结构闸（键集/形状/载荷长度） | 仍是量化误差量级，但落在**两条链之间**的差上（随机游走，不放大） |

**绝不放行的三档（一律 `ProtocolError`，绝不静默降级）**：① 容器坏（截断 / 头不是 JSON / `wfmt`/`ofmt`
不认 / 项集合或载荷长度与基准不符）；② **魔数被改坏、头却自述 delta**（`_container_shaped` —— 身子是
delta 载荷，当权重落盘即静默污染链）；③ 缺 base（worker 侧「拒发」、hub 侧「拒收」：上一轮 landed ckpt
被 prune / 换了 traj 目录 / `init_weights.json` 不在）。
**唯一宽容的一档**：**不是容器**（旧 worker / 冒烟回显送来的整份 JSON / tar）⇒ 按旧形态**原样**落盘 +
一行 WARN（发布端与节点代可能错位，旧代节点不该让整条腿的 job 全废）。

**刻度（2026-10-14 起：全部启用，无 A/B）**：用户令「不需要 A/B，全部启用」⇒ `--wire-diet` 缺省翻 1
（`plan/wire-diet.plan.md` §6 的真机 A/B 至今**未跑**，风险自担；决策 `DECISIONS.md`
§2026-10-14-goalnn-wire-diet-enable-all）。两个**回退旋钮**（都不改代码、只改 rl-config）：

| 想关掉 | 旋钮 | 一并关掉的 |
|---|---|---|
| M1+M2（reward 前置 + 字段 f16） | `rl.wire_diet: 0` | 只这一项 |
| M2 的内容寻址 blob + **R1/R3 的 delta 形态位** | `rl.slim: 0` | opt/ref/init/demo 全走内联 base64（上行回到 ~4.4 MB） |

R1/R3 的形态位挂在 `use_init_blob` / `use_opt_blob`（= `slim AND 有字节`）上 ⇒ **缺省早已是「开」**
（自 M4 切片 2 / M3 落地那个 commit 起），本次翻的只是 M1/M2 那一档。两档的**计数**（这一轮到底走的哪档）
从日志行 grep `base_sha=identity` 即可复算。

---

## §93 续段重启：停课 → 改大 iters → 开课 ⇒ 云机领到**续段**（2026-10-14，`plan/offline-segment-restart.plan.md` · 决策 `DECISIONS.md` §2026-10-14-goalnn-offline-segment-restart）

**用户报障**（2026-10-14）：y5-hit 设 iters=100 收官，手改 iters=500 想续跑，云机**一直不领任务**
（20 次轮询全是 `y5-hit[completed；…；包过期]`），重启课程 / 重启 trainer+hub / 手动删包重导
「都试过了没效果」。用户拍板期望行为 = **「手工停课，调大课程 iters 参数，再开课后，自主 worker
能继续领到该课程续跑」**。

这条链上有**三处独立断点**（都只在「没有人主动点『导出任务包』」时暴露），本次一并修：

### 断点① 「跑满」闸没有出口（hub 侧，**死锁**）

判据是 `completed_pack_sha == sha256(当前包 zip)`（`hub/queue_offline.py:1024-1041`），由云机自报
`end_it_reached` 盖章（`hub/offline.py:374-378`）。**全仓没有任何写点会把 `completed_pack_sha` 清成
`""`** ⇒ 唯一的解封途径 = 换包（sha 变 / 包不在时 `pack_sha==""` 放行）。而导包是**需求侧**触发的
（★M4：缺包/过期包 ⇒ claim ⇒ `pending_export` ⇒ `/api/autoOfflineHandoff`）——`completed` 挡住 claim
⇒ 没有需求 ⇒ 没有导包 ⇒ **死锁**。实测：人手动点「导出任务包」立刻解（新包 sha ≠ 旧章 ⇒ 读面
`ready/claimable=true`）。

**修法**（`dashboard/src/server/actions/auto-offline-handoff.ts::ensureFreshTaskBundle` +
`course-lifecycle.ts::openCourse` 接线）：**开课顺手保新鲜** —— 盘上那份包**已被消化**（权重/代码比
包新）⇒ 作废 + 重导。开课 = 人对「下一段」唯一的显式表态；这一刻本机权重必然比旧包新（云端/本机的
轮次已并回 `weights.json`）⇒ 规则表 ④' 必然命中 ⇒ 新包 sha ≠ 旧章 ⇒ 闸自动开。
★ **缺包不预造**（★M4 口径保留：无包时云机 claim 走自动交接那条腿）；★ 失败不连坐开课。

### 断点② 云机「本机优先」不认续段（**决定性**）

`remote/offline_boot.py` 判定表：产物目录三件齐 ⇒ `local_first=True` ⇒ **刻意不从包导入
plan/manifest**（包只当 code/TS 备源）⇒ 拿**旧段**计划跑 ⇒ `plan_run.py:477-486`「本机段落已完成」
立刻 noop。现场：包是 `plan start_it=100 / end_it=500`，云机日志却是
`续跑起点 it100（计划 it0 → it100）`。

**修法**（判据 **J1**，纯函数 `pack_extends_local`）：
`local_first = 三件齐 ∧ ¬force_pack ∧ ¬包是本机进度的加长段`，其中
**加长段 ⟺ `包.plan.start_it == 本机.last_it` ∧ `包.plan.end_it > 本机.end_it`**
（包侧起点从**包内 `plan.json`** 读，不用 `task.json` 的 `it` − 1 那条算术）。
两条真的时候收包只会**往后接**：`ArtifactStore.start` 换段 ⇒ 新 state `last_it = plan.start_it` ⇒
`plan_run` 的 `todo = [it for it in planned_range() if it > last_it]` 正好是续跑，**一条旧轮都不重跑**。
其余一切情形（回退段 / 等长段 / 更长段 / 读不到 plan）**逐字维持本机优先**。
这是对 `DECISIONS §2026-09-24-goalnn-offline-local-first` 的**局部推翻**（判据收紧，不是删掉）。
`describe_local_vs_pack(..., adopt=)` 把「收包」这一档也打进日志（静默换段与静默**不收**包一样难查）。

### 断点③ 续跑锚点在云机侧 100% 失效（接口写岔 + 静默）

`remote/offline_boot.py::fetch_resume` 建的是**元信息** URL `…/offline/resume?course=<课>`，把
`&it=N&name=<件>` **接在同一条 URL** 上去取三个件的**字节**；而 hub 按**路径等值**分派
（`hub/http_face.py:425/427`）⇒ `it`/`name` 被整个忽略 ⇒ 每次拿回那段 55KB 元信息 JSON ⇒
`run_loop.py:274-280` 的指纹闸判「传输损坏」丢弃 ⇒ **锚点从未被采纳过**。

实测（本机 hub，两条 URL 逐字对照）：

| 请求 | 状态 | 字节 | sha256 |
|---|---|---|---|
| `/offline/resume?course=y5-hit&it=100&name=weights.json` | 200 | 55150 | `fa8d94e1…`（= 云机日志的「实得」） |
| `/offline/resume/blob?course=y5-hit&it=100&name=weights.json` | 200 | 385943 | `e5f54d92…`（= 云机日志的「声明」） |

**修法**（判据 **J2**）：字节腿改走 `OFFLINE_RESUME_BLOB_PATH`（`common/protocol.py:622`；云机侧
`offline_boot.py` 刻意不 import `common`/`remote` ⇒ 自拄字面量 + **常量对账用例**）；
hub 的元信息端点收到 `?name=` ⇒ **响亮 400** 并指路 blob 路径（静默忽略正是这个缺陷活了整整一天
的原因；老客户端的最终行为与事故前逐字相同，只是现在看得见）。

### 用例缺口与守卫（为什么能活一整天）

- hub 侧有端点用例（`tests/hub/test_offline_resume_anchor.py:182` 用的就是 blob 路径），
  但**客户端侧没有一条断言 URL 形状**（`tests/remote/test_offline_eval_wiring.py` 的假 HTTP
  只判 `"name=" in url`）⇒ 写岔没人拦。本次两条 URL 都钉死 + 常量对账。
- 判定表用例（`tests/remote/test_offline_local_first.py`）：续段收包 / 等长不收 / 回退不收 /
  **包无 plan 不收** / `force_pack` 仍优先，五档逐条。两者都做过**先红后绿**反证
  （把判据退回修复前，用例必红）。

### 残留缺口（**未修**，见 plan §7）

① 课**一直开着**（不走停/开）而人只改了 iters ⇒ 死锁仍在（控制台在收官时自动重导会把「已收官」
这个生命周期状态抹掉，且每门课跑满都烧一次分钟级导出 ⇒ 留作下一个决定）；
② 云机**同一会话内**已服务过同名包 sha ⇒ 不再领（`offline_boot.py:1766`，防自激的必要闸）——
本次靠「换包 sha」自然绕过；
③ 锚点只服务 hub 认定的那**一轮**（最新同轮齐全），不补全区间。

## §92 wire-diet 落地 M0（R0）：本机权威副本的**身份映射**（`course_cache`）+ `manifest.opt_from`（2026-10-14，`plan/wire-diet.plan.md` §3 R0 / §11 · 决策 `DECISIONS.md` §2026-10-14-goalnn-wire-diet-m0）

**触发**：R1（权重 delta i16）/ R3（opt delta f16）让 hub 的**权威字节**从「回传的原始字节」变成
「重建产物」——与 worker 本机那份 f32 全量**必然不同 sha** ⇒ 内容寻址缓存（键 = 权威字节 sha）逐轮
失配，净账是**负的**（R1 省 200,659 B 上行 / 多付 387,540 B 下行；R3 省 372,214 / 多付 614,400）
⇒ **没有 M0，M3/M4 不能上**（plan §5 把 M0 记成两者的硬前置）。本次落地 M0，代码是**惰性**的
（R1/R3 未上 ⇒ 对外行为与今天逐字节一致）。

**做了什么**

- 新模块 `remote/course_cache.py`（**L0**，只 stdlib）：住**持久根**
  `<cache_root>/course_cache/<course_fp>/{pending.json,latest.json}`，`record_pending → confirm →
  hit / invalidate`；命中自校 = 两份本机副本存在 + 字节数 + sha256。**字节本体不复制** —— 就是
  `blob_cache/<sha>` 里的那两份（`train_core` 的产物段本来就把它们写进去：weights 见
  `_cache_produced_weights`、opt 见 `_cache_blob`）。
- 接线四处：① `download._resolve_weights`（init）与 `train_core.run_training_core`（opt）**先试身份
  命中**（零字节、零降质；身份不成立 ⇒ 逐字节落回既有内容寻址/五源路径）；② `job_round._on_settled`
  → `course_cache.settle`；③ `hub_client.publish_job` 写 `manifest["opt_from"]`；
  ④ `job_fs.prune_job_dirs` 豁免名单（与 2026-09-17 `blob_cache` 漏项同型：没给 `--cache-dir` 时映射
  落在 `work_dir` ⇒ 不豁免就会被当旧 job 目录删掉）。
- 发布端扫 job 目录（`hub_client._previous_job_id`）而不是让读取端推「it−1 邻接」：身份映射的键就是
  `job_id`，读取端再推一遍 = **第二份真相**；判据含 `course_fp`（多课程单进程否则串链）；扫不到
  （首轮 / 上一轮已 prune / 换机重开）⇒ **不添键**（旧端忽略未知键，但「没有键」才是「回退内容寻址」
  的准确表述）。
- 记账：`wire.hits` 新增 `init:local` 归因位（与 code/ts_code 同格）。
- 用例 **18 例**（`tests/remote/test_course_cache.py`：命中 / 身份不符 / 自校失败（prune 挤掉 / 坏件）/
  输了竞速作废 / pending 不算命中 / 课程分区 / 写失败只丢优化 + 接线：`settle` 状态映射 · 发布端
  `opt_from` 的课程与 run 分区 · 解析端命中与回退 · prune 豁免）；`tests/helpers/remote_dag.py` 登记
  `remote.course_cache: 0`，三条拆分守卫白名单各登记一条新边。

**★ 头号陷阱（实施期新发现，plan 没写死）**：**输了竞速的那台也跑出过一份产物**，而 hub 的权威链是从
**赢家**那份重建的 ⇒ 若「写完就算可用起点」，这台机器下一轮会拿**自己那条链**当起点 = **静默分叉**
（日志一切正常，只有 hub 那条链越偏越远）。所以映射做成 **pending → confirm**：产物落盘只写
`pending.json`；`post_result` **200 受理**才升 `latest.json`；**403/409** ⇒ `invalidate` 清掉
（409 分不清是自己重试还是别人赢，按最严处置 —— 最坏只是少省一次字节）；其余（含 `None` = 回传没
送达）⇒ **不动**：`pending` 留着无害（命中判据是 `latest`），当下作废它反而有风险（备份/半离线尾巴
可能稍后把这份送上去）。

**与 plan v2 的偏差**：plan §3 R0 的 `latest.json` 草图是 `weights_local_path` / `opt_local_path`
（本机 f32 副本另落一处）；实施改成**只记 `(sha, bytes)`、字节复用 `blob_cache`** —— 另落一份等于
同一份字节有两处真相，且新目录不进 `prune_caches` 的容量预算 ⇒ 无界。这是本文件里唯一一处「与 plan
不同的字段名」，读实施时以代码为准。

**未取读数**：M0 单独**无字节收益**（前置项）——它的价值要等 M3/M4 的值出来才能量（届时报「身份命中
率」与「省下的下行字节」）。M5（节点侧 `cache_dir`）决定它**跨会话**是否还有效：没给 `--cache-dir` 时
映射住会话级 `--out` 下（跨会话收益 = 0），而那条配置在节点/平台侧、不在仓库里 ⇒ 动作是**取证**
（`docs/nn.progress.md` 开放问题 #27 ③），不由 agent 猜路径。

## §91 wire-diet 落地（M1+M2）：打包端先算 reward + 字段 f16（2026-10-14，`plan/wire-diet.plan.md` v2 · 评审 `plan/wire-diet.review-bf.md`）

**触发**：家宽晚高峰链路掉到几十 KB/s，一轮 payload 下行 1.72 MB + 上行 0.76 MB ⇒ 传输 >100 s。
v2（评审后修订）把方案拆成 M0–M7；本次落地 **M1+M2**，开关 `--wire-diet`（`rl.wire_diet`）
**缺省 0 = 逐字节旧行为**。

**做了什么**

- `common/payload.pack_payload` 新增两个**可选**钩子：`member_bytes(shard_dir, filename)`
  （替换字节 / 原样（None）/ 丢弃（`DROP_MEMBER`））与 `shard_extra(shard_dir)`（每 shard 新成员；
  与盘上成员同名即 `ProtocolError`）。缺省 None ⇒ 旧路径一行都没多走
  （「no-op 钩子 vs 不传钩子逐字节相同」有用例钉着）。
- **落地时撞上门禁，顺带拆了一刀**（两处，都已在 `tests/helpers/remote_dag.py` 登记层号）：
  ① `remote/hub_client.py` 已 993 行（LOC 预算 < 1000，`tests/test_python_loc_budget.py`）⇒
  把「发布端 payload 封装」整块搬到 `remote/payload_pack.py`（`pack_payload_zip` + 两条自检 +
  重打上限；只 import `common.*` ⇒ **L0**，hub_client 仍是 L1，无连坐）；
  ② 文件名/版本/f16 字段表起初定义在读端 `worker.ppo.np_core`（L1），而写端 `remote.payload_slim`
  不得 import `worker.*`（否则它的秩被抬到 2、hub_client 就得升 3，`code_snapshot` 那串全要重排）
  ⇒ 常量下沉到 `common/shard.py`（**两端都够得着的唯一定义处**）。这条同时收窄了评审里
  「常量住读取端」的写法：**住 common** 才是两侧真一致。
- `remote/payload_slim.py`（新，**唯一实现**）：
  P1 = 用**显式** `reward_spec` + `it` 在打包端把 `metrics.npy` 算成 `reward.npy`（丢掉 metrics）
  ＋ `reward_meta.json`（`it` / `metrics_version` / `formula_hash`）；
  P2 = `scalars` / `extra` / `lp_move` / `lp_fire` 存 f16（`RL_F16_FIELDS` 单一来源；
  `value` 明确不在表内 = GAE 基线）。变换**只在内存**完成 ⇒ 打包仍决定性
  （逐成员回调 + `_add_bytes`；落临时 f16 文件会把新 mtime 写进 tar 头 ⇒ sha 每打一次都漂）。
- 节点侧（`worker/ppo/np_core.py`）：`load_shard` 两条奖励来源 —— 盘上有 `metrics.npy` 就走老路径
  （逐字节不变），**只有** `reward.npy` 就校验 meta 后直读（**reward_version** / it /
  metrics_version / formula_hash 任一不符 ⇒ `ProtocolError`，内容决定性）；
  `discover_shards(need_any=…)` / `discover_rl_shards` 同时认两种形态。
  四道门里 **`reward_version` 是补的**（评审只点了 it/版本/指纹）：节点的 code.zip 可能比 hub
  旧/新，两版算式产出的 reward 在数值与形状上都无从分辨 —— 而这是**唯一**能看见代际差的那道门。
- `remote/hub_client._shard_metrics_version` 那条「发布端只读声明、不碰 metrics.npy」的注释已改写：
  wire-diet 打开后 P1 会真读 metrics.npy（plan §2-6 要求同 commit 改，本 commit 就是那个 commit）。

**判据（实测/用例）**

- **真值等价**（`tmp/wire-audit7.py`，真 payload 抽 3 shard）：新路径 reward 与旧路径**逐元素相同**
  （`max|Δ| = 0.0`），且 `course spec.identity() == manifest.formula_hash` ✓。
- **接口面**（`tmp/wire-audit8.py`）：真走两遍 `publish_job`（`wire_diet` 0/1）——
  归档成员集分岔（off：metrics.npy / on：reward.npy + reward_meta.json，f16 四字段、value 仍 f32）、
  `payload_fmt` 只在 on 档出现（off 档无该键）、两档都能被 `load_shard` 按四道门读出且 reward
  `max|Δ| = 0`。⚠ 该探针的合成 shard 很小（N=16，obs 痏子占大头）⇒ 体积比只 **−5.9%**，
  不代表真实轮次的 −27%（后者见 §1 的 190 shard 实测）。
- **f16 真值误差**（绝对，判据 ≤1e-3）：scalars 2.436e-4 · extra 2.254e-4 · lp_move 9.708e-4 ·
  lp_fire 4.668e-4 —— 四个字段在**真值域**上都过了（v1 的误差表缺 lp_fire，本次补量）。
- 新用例 23 例（`tests/remote/test_payload_slim.py` 12 · `tests/worker/test_reward_npy_shard.py` 11）；
  另修 3 处**镜像签名**的测试替身（`pack_payload` 钩子 2 个形参 + `discover_shards` 的 `need_any`）
  —— 替身少收形参就是只在重打路径上炸的哑弹；自检那组用例改拦 `remote.payload_pack.*`
  （`monkeypatch` 的目标必须与真实查找点同一命名空间）。
- **门禁**：`bash tools/githook/nn-python-gate.sh` 绿（ruff + mypy + pytest `tests/ e2e/` 全量）。
  途中被三条存量护栏拦过，都已按“修根因”处理而不是消音：LOC 预算（⇒ 上述拆分）、
  `remote_dag` 层号（⇒ 两个 L0 条目 + 常量下沉）、复用账本的同名基线（`ShardSlim.summary`
  ⇒ 改名 `fmt_line`，那是**只许降**的计数，不能抬）。
- 与 hub 本地 shard / 血缘无关：`data_fp` 只取 shard 的 `(name, wver, stage, seed)`
  （`common/manifest.py`）⇒ D12/D14 判据不动；`metrics_stats` 也不受影响（它读**训练侧**本地
  traj 目录，节点 rollout 那一支本就跳过）—— 评审里「节点侧诊断降级」的担心据此作废。

**未取读数 / 回退**

- **真机 A/B 未取**（配对 ≥10 job，比 p50/p90）：**在此之前 `--wire-diet` 保持 0**。
  回退档 = 开关置 0（逐字节旧行为）；`payload_fmt` 只在真的改了字节时才进 manifest。
- 未做：M0（`course_cache` 身份映射）· M3/M4（权重 / opt delta，依赖 M0；M4 还要 hub 能解码
  torch 张量）· M5/M6（节点侧 `cache_dir` 取证 + inventory 观测）。

---

## §90 PPO job 生命周期收口：lost 可判 · 重启按 runId 作废 · 重发入口 · 残留自动清理（2026-10-13，plan/ppo-job-lifecycle-ownership）

**触发**：2026-10-13 06:17–06:45 事故（x27-noleash）——人工 `rm` 掉刚发布的 job 目录 ⇒
细粒度腿**静默挂死 28 分钟**（`/result` 的 404 ≡ pending；没有超时、没有重发、没有一行日志）。
根因一句话：**发布出去的 job 没有所有者**（`publish_job()` 把目录一写就撒手）。

本刀把这条链补成闭环：**可观测（lost 可判）→ 有预算（等待有主）→ 可撤（重启/人都能显式撤）
→ 可重发（不必重启进程）**。五段按落地顺序（M1 → M2 → M3 → M5 → M4），每段一个判据、一份测试。

### M1 lost 可判 + 看门狗自愈（`trainer/loop_remote_drive.py` · `remote/hub_http.py`）

* **判据 = `/jobs/{id}/status` 的 404**（未知 jid 现成 404：`hub/result.py::_get_status` 的
  manifest 检查 + `queue_observe._job_dir` 哨兵路径）⇒ **hub 一行未改**。第一轮评审 F1 已核过：
  原提案的 `state=unknown`（改 `queue_observe.job_status` 内部调度摘要）对 HTTP 面是 no-op，
  把 404 改 200 反而是状态码契约变更（波及 `_wait_state_note` / `wait_job` / 控制台）。
* 三态分类写死在 `hub_http.job_liveness`（唯一实现）：**404 ⇒ unknown**（起表 `lost_since`）·
  **200 ⇒ alive**（任意 state 都算「hub 认识」⇒ 清表）· **其它/异常/超时 ⇒ unreachable**
  （**不动表**）。判错一档的代价：误判 lost = 一次完整重发 + 重算；该撤不撤 = 继续挂。
* 节流 `LOST_PROBE_SEC=30`（探测挂在**每次让位**上，不节流就行成 hub 新轮询热点）；
  宽限 `LOST_GRACE_SEC=60`（`publish` → hub 扫到目录之间有秒级窗口）；**检测上界 = 宽限 +
  2×拍 ≈ 120s**（DoD 按上界写，不按「60s 内」）。
* 判 lost 的动作 = **一条流程**（M2/M3 共用同一组原语）：① 账本 `job_cancelled`（幂等净态门）
  → ② best-effort `POST /admin/unfreeze`（冻结只住 hub **进程内存**，文件面清不掉；不清 ⇒
  同 jid 重发后 `/result` 立刻 410 ⇒「自愈」变「停腿」）→ ③ best-effort `POST /admin/cancel-job`
  （**404/409 一律容忍**：409 = 在飞，hub 不撤 ⇒ **不删目录**，留给在算的 worker 回传）
  → ④ 过护栏删目录 → ⑤ 丢 `ctx.remote` ⇒ **下一拍重发同一 jid**。
* 重发为**同 jid**：幂等键 `(runId, course_fp, it, init_weights_fp, data_fp)` 不含 code/时间
  ⇒ 同一份活复活；账本多一条**复活** `job_pending`（晚于 `job_cancelled`），hub 认领闸按
  净态对账放行——这是六轮 F1 的既有机制，不新增第二事实源。
* 连败预算**复用** `_bump_remote_fail`（抽自 `_handle_remote_failure` 尾段；3 连败 ABORT 停腿）
  ——**不新增** `LOST_REPUBLISH_MAX` 第二条命（评审：一个阈值、一份判决）。
* 等待打点：细粒度路径每 `WAIT_REPORT_SEC`（**300 → 120**，与 `wait_job` 共用同一常量）
  打一行 `_wait_state_note`。这条路径没有超时兜底，打点就是唯一的现场可见性——
  06:17 事故的「安静」正是它的缺席。
* 时间账不新增字段：`t_ppo`（发布墙钟）同时就是看门狗的「发布时刻」（一个事实一个字段）。

**已知不对称（明写在代码 TODO 里，不假装覆盖）**：`transport="push"`（直推节点）的状态面是
`push_client.poll_result`（另一端点、另一套 404 语义）⇒ 本刀只在 hub 路径生效。

### M2 重启 = 按 runId 整体作废并兑现到磁盘（`hub_client.cancel_jobs_of_previous_runs`）

旧行为：`cancel_stale_jobs` 只取消 `it <= 当前`、**只在发新活那一刻**跑、**不删目录**……
三重后果：盘上残留逼人 `rm`（**事故入口**）；重启→首次 publish 之间有 11 秒窗口旧活仍可领；
「重启了就从头再来」从未被实现。

新行为：腿启动时（`TrainingLoop.__init__`，单课 `run_rl` 与 serve 开课/引擎重建两条路都过这里）
扫本课账本，取**净态仍为 pending 且 `runId != 当前`** 的 jid（**取消 `it <=` 限定**）：
账本 `job_cancelled` → 解冻（best-effort）→ `admin/cancel-job`（409 在飞 ⇒ 保留目录）→
**带护栏删目录**。

* **护栏 `reap_job_dir`（M1/M2/M3 共用一份）**：目录在盘 ∧ `manifest.json` 在盘 ∧
  `job_id == jid` ∧ `runId == 账本行 runId` ∧ `it == 账本行 it`——任一不符 ⇒ 拒删 + WARN。
  不校验就删是**新**的事故源，而它要防的正是「账本与目录错位」这一形状（06:17 人工 rm 误删新 job）。
* `RUN_ID` 是**进程级**常量（`trainer/dispatch_queue.py`，serve 一进程多课共享）⇒ 同进程内
  停/开课**不**触发（那正是 M3 的活）；缺 `runId` 的历史行/歧义归属一律不碰（`queue_scope` 的
  「歧义绝不猜」口径）。
* 失败面：hub 不可达 ⇒ 只降级（账本照写、目录照删），**永不抛**——清不掉不能阻断开课。

### M3 「重发本轮 PPO」意图（`worker/loop_control.py` + `loop_remote_drive._maybe_consume_redo` + 控制台）

为什么不新造通道：控制台与训练进程之间**已有**一套「意图文件 + 幂等回执」
（`tmp/loop-control.json` 的暂停/恢复，用户 2026-09-18 定案：不为此在训练进程里再挂 HTTP 服务）。
本刀沿用它的形状：意图 `tmp/<课>/redo-ppo.json` `{version,it,at}`（控制台写）、回执
`tmp/<课>/redo-ppo.applied.json` `{version,it,at,pid,ts}`（训练进程写；`pid` 存活核对 + `at`
回显被消费的去重键 = 「读到没有」的唯一依据）。

* **去重键 = `at`**：训练侧每拍读一次；同一份意图只执行一次（没有它就会**每一拍**再撤一次刚
  重发的活 = 无限重发，比不修更坏）。刷新 `at` = 再来一次；手写意图缺 `at` ⇒ 退回文件 mtime。
* `it <= 0` = 对**当前轮**生效；正数 `it` 只对那一轮生效（对不上就原地等，不抢跑）。
  控制台**不回填**面板行上的 `iter`（那是最后一条 iteration 事件 = 上一轮；回填一个落后的
  数字只会让意图永远等不到 ⇒ 按钮「点了没反应」）——**缺省 `it=0`**。
* 命中 ⇒ 撤当前 sess（同 M1 的撤单流程）⇒ 丢 `ctx.remote` ⇒ 本拍走正常发布路径 **同 jid** 重发。
  与 2026-10-03「在飞不撤」裁决不冲突：本刀不硬杀在算的租约，只是不再等它。
* 坏文件只喊一次（按错误文案去重），宁可不动作（保守方向与 `ControlApplier` 同口径）。
* 控制台：`dashboard/src/server/actions/redo-ppo.ts`（`redoPpo`）+ `api/route.ts` 的 `redoPpo`
  动作 + 课程行按钮「重发 PPO」（只在本地调度中画）。动作只写意图文件，**不碰进程、不碰 hub**。

### M5 无主残留目录的自动清理（**扩展** `_rotate_cleanup`，`worker/loop_guards_sweep.py`）

`remote-jobs/` 并非「只增不减」——已完成 job 已由 `keep_iters` 轮转删除；真正只增不减的是
**没有 result 的残留**（取消的、`fail.json` 的、旧 runId 的），正是「人看到就想清」的那一堆
（也是本次事故的误删对象）。**同一道闸**（不建 `.archive` 第二份配额）：
`it <= it-keep_iters` ∧ 无 result ∧（`fail.json` 在 ∨ 账本净态 = `job_cancelled`）⇒ 删。
未过窗的、账本读不到的、仍 pending 的（**hub 侧冻结的也走这条**：冻结只住 hub 内存 ⇒ 盘上/账本上
它仍是 pending）一律保留。

### M4 弱版：开关对不上账时一行可 grep 的 WARN（`trainer/loop_serve.py`）

06:17 现场「serve 说已开课在跑、hub 说未开课不派发」的取证结论（评审 F6，写死在案）：
**两边读的是同一个标记文件**，06:17 的分歧是**时间线**，不是两套判据——所以本刀**零行为变更**，
只把两类不一致喊出来（`switch_mismatch_warnings`，纯函数）：

* `no-marker`：本地在跑但开课标记不在 ⇒ `hub 不会派发新活`；
* `paused`：标记在、也在跑，但被控制台暂停 ⇒ `hub 仍会派发，在飞/新活可能白算`。

去重口径与 `ControlApplier` 的「只在变化时产出日志」同源：每个 `(课, 类型)` 只喊一次，
恢复一致后自动摘名（**再犯再喊**）。强版（openCourse/stopCourse 双写、派发强制读标记）**不做**
——它与 `reopened_parked` / `_no_marker_warned` 的既有语义要对过再定，且取证还欠 markdown mtime 对齐。

### 边界（不许顺手改）与已知欠账

* **任务侧一个字不动**（命数/敌数/max_ticks/课程奖励）；**不改 PPO 竞速机制**（多 worker 竞速 /
  备份副本 / fanout race）；**不新增第二事实源**（撤销/完成仍以账本净态 + 目录为准，
  `store_ledger` 的折叠口径是唯一实现）；**不动 `probe_job_result`**（404≡pending 是三条链共用的语义）。
* 已知欠账：① push 腿看门狗（同上）；② M4 取证的现场时间线对齐（markdown mtime + 控制台账本
  + `hub-server.out` / `trainer-cluster.log` 两侧时间戳）尚未做——那需要现场日志，agent 不碰 `tmp/` 现场；
  ③ 真机复验（`rm -rf tmp/<课>/remote-jobs/<当前 jid>` ⇒ ≤ 宽限 + 两拍内自动重发）由用户手工执行。

### 验证（本次）

* 新增：`tests/trainer/test_ppo_watchdog.py`（M1：重发同 jid / alive 清表 / unreachable 不重发 /
  节流 / push 不碰 / 3 连败 ABORT / 等待打点 / 复活行重新可领）· `tests/trainer/test_ppo_redo.py`
  （M3 消费语义）· `tests/trainer/test_loop_serve_switches.py`（M4 纯函数）·
  `tests/remote/test_hub_liveness_cancel.py`（`job_liveness` 三态 · `unfreeze_job` ·
  `admin_cancel_job` 四态 · URL 转义）· `tests/remote/test_cancel_previous_runs.py`（M2 + 护栏）。
* 扩充：`tests/trainer/test_loop_guards_split.py`（M5 两个用例 + 顶层 import 面申报）·
  `tests/trainer/test_loop_control.py`（redo 意图/回执矩阵）· `dashboard/tests/redo-ppo.test.ts`（控制台半边）。
* 端到端（M3 的 DoD#3）：`e2e/test_loop_supervisor_integration.py::test_redo_intent_cancels_and_republishes_the_same_jid`
  ——真驱动（不替 `_remote_ppo_step`）里：等远端 PPO 时写一份意图 ⇒ 账本 `job_pending → job_cancelled →
  job_pending`（复活）、发布两次**同一 jid**、回执落盘、回传后照常结算 it1。

## §89 传输护栏 v2：定长读废掉空闲判据（`read1`）+ 时间窗采样与 2 窗迟滞 + 失败尝试入账（2026-10-13，plan/body-transfer-guard-v2 + 首轮评审 R1–R8）

> **合并说明（2026-10-13 rebase → `origin/goal-nn`）**：本条原写于 `3c603ba9`（当时本文件最大 §84、
> 无 Range）；目标基线已先落地 §2026-10-12-transfer-jitter-tolerance 与 plan A/B/C（**payload Range
> 断点续传**、上传让路点、控制面死线）。故下文里「HEAD 无 Range」「不引入停抽」两条**前提在合并基线
> 已不成立**。本次合并口径 = **保留上游的 Range / `WIRE_REROLL_GAIN` / 速率衰减 / 让路基建**，在其上
> 补本条的 `read1`（M1）+ 时间窗采样与 2 窗迟滞（M2，**取代**上游 §86 的「每块一点」采样：累计口径会把
> 「快开后再降速」当好签定论）+ `BodyTimeoutError`（M3）+ `failed=` 入账（M4，重抽尝试按**本段**字节计，
> 避免带 Range 时跨尝试重复）+ M7。作废的备选⑦（不引入停抽）随之取消；「半截仍作废」改为
> 「Range 续传，仅当服务端忽略 Range 才真作废（`_wire_note_resend`）」。

**触发**（真机 log，2026-10-12/13；**原始 log 未入仓**，本条只记代码侧结论）：一个 job 的传输账
`合计 1.31MB/343.5s`，`other=343.7s` 独吞关键路径；同一 job 只有一行
`body 超时：总耗时 > 300s（已收 786432 bytes）——链路太慢，重试`，而**链路不慢**
（同日其它 job 1.2–7.9MB/1.4–16.1s）。

### R1（真因）：`resp.read(amt)` 的**定长**语义把 45 s 空闲判据整个废掉

`http.client.HTTPResponse.read(amt)` 不是「读一次」，而是**循环 `recv` 直到凑满 `amt` 或 EOF**；
socket 超时是**每一次 `recv`** 的超时 ⇒ 隧道只要每 < `idle_timeout` 吐 1 个字节，它既不返回也不超时，
`body 停滞` 判据**结构上永不触发**，只剩墙钟闸（`BODY_TOTAL_TIMEOUT_SEC = 300`）兜底 —— 这正是
现场那条 343.5 s 的形状。本机滴流 socket 实测（脚本已删，形状抄进用例）：

| 场景 | `resp.read(256KB)`（旧） | `resp.read1(256KB)`（新） |
|---|---|---|
| 每 0.3 s 吐 1 字节（间隙 < timeout=0.5s） | **2.11 s 后一次性返回**（4× timeout），空闲判据一次没响 | 9 次调用逐块返回 |
| 单次真停 1.0 s（> timeout） | 1.96 s 后抛 `TimeoutError`，**已收的 3 字节丢了** | 1.11 s 后抛，**已拿到 3 字节** |

### R2′：**一次性采样**在两条链路上都失效（v1 稿的 R2 + R8 合并）

旧形状 = 「只在首块判一次」（`probed` 一次性）。慢链路上这一块的采样时间要等满一整块（256KB @ 873B/s
≈ 300 s）；而只修 M1 之后首块又**太小**（`read1` 首返可能只有几十字节）⇒ 判据拿一个不足样本下
`should=False` 就**永久关掉自己**。探针 2（假响应 + 真 `_read_body`）四形状实跑：

| 输入形状 | `allow_reroll` | 实测 | 含义 |
|---|---|---|---|
| 一块 256KB 耗 4 s（64KB/s < 80KB/s 地板） | True | `WireSlowError @4.00s` | 旧决策点 = **一整块的时间** |
| 同上 | False（最后一次尝试） | `TimeoutError @4.00s`「已收 262144」 | 只剩墙钟闸（R4） |
| **首块 0.05 s、其后每块 4 s** | True | `TimeoutError @4.05s`「已收 524288」 | ★ 现场那条行**可复现**：唯一一次采样被首块用掉 ⇒ 判据永久关闭 |
| 每次 `recv` 只还 4 KB（read1 语义） | True | `TimeoutError @3.01s`（判据一次没响） | ★ **只修 M1 会更糟** |

### 三刀

| 刀 | 改动 | 收益 |
|---|---|---|
| **M1** | 新增**唯一的收字节口** `_recv_some(resp, limit)`（= `read1` 语义），`remote/http.py` 与 `remote/tailscale_boot.py` 两处 `_read_body` 同改 | 空闲判据恢复语义（「45 s 真的没有新字节」才触发）；采样点从「每 256KB」变「每 recv」，为 M2 供料 |
| **M2** | 采样按**净时间窗**（`win_elapsed ≥ WIRE_PROBE_SEC = 3s`，净值 = 墙钟 − Σ让路）触发，不再用一次性标记；**连续 `WIRE_REROLL_PROBES = 2` 个慢窗**才断 | 慢链路不必等满一块；单窗抖动 / 重连后 TCP 慢启动不误判；每次重抽的浪费上界从「≤1 块 256KB」改为「≤2 窗」 |
| **M3 + M4 + M7** | `TimeoutError` 带已收字节；失败的尝试入 wire 账（`failed=`）；prefetch 轮开始请求第一份时 `_wire_start` | 现场「other 343.7s 里那 300 s」从残值黑箱变成可归因读数 |

### 关键设计（评审纠出来的五处）

1. **`read1` 只有一个口子**：`_recv_some` 的回退分支（`getattr(resp, "read1", None)` 为 None 才用
   `read`）只服务**测试替身**；真 `HTTPResponse` 恒有 `read1`（py3.3+）。防「测试绿而生产没修」靠
   **parity 用例**：真 `HTTPResponse` 走的是 `read1`（不是静默回退），同一条假响应上
   `read(amt)` / `read1` 拼出的字节序列一致。
2. **两侧孪生是结构性的，不许抽共用模块**：`remote/tailscale_boot.py` 是**单文件自包含**的
   （`tests/test_remote_dag.py` 钉死它连延迟 import 都不许有：它最早被拉起，且三个 notebook 从
   GitHub raw **单独拉这一个文件**）⇒ `_recv_some` / `_reroll_decision` / `_read_body` 的孪生
   只能留在两处，**必须同改**，两侧单测各自钉**同一组数字**。这一格记在
   `tests/test_reuse_ledger.py` 的 `BASELINE_EXACT = 13`（有意欠债，见该文件注释）。
3. **迟滞不是 1 而是 2**：链路是 **44× 双峰**（`plan/minimize-payload.plan.md` §4.0），单个 3 s 窗的
   坑是常态；更关键的是**换连接后的第一个窗天然慢**（TCP 慢启动：RTT 爬坡 + 拥塞窗口起点小）
   ⇒ 一窗就断等于「每次重连都自我判死刑」。代价是多花一个窗（≈3 s）才决策。
4. **`_reroll_decision` 只加一个关键字**：`remaining: int | None = None`。缺省 = `total - got`
   = **旧的累计口径，逐字不变**（既有纯函数用例一条断言都没改）；窗口口径必须由调用方显式给
   「还差多少收完」（窗内 `got` 不是全程进度）。窗宽与判据的 `probe_sec` 读**同一个常量**：
   否则将来调窗宽会让判据静默失灵。
5. **失败账的口径划分（不许相加成一个数）**：`failed` = 尝试**没成功**（超时 / 瞬时网络错 /
   重抽 / 被 P1 挤走）的**传输墙钟**（不含排队，排队归 `wait=`）；`wasted` = 重抽作废的**字节**；
   `preempt_wasted` = 被挤走作废的**字节**。`failed.sec` **进** phases 行也**进** `wall` 的 `max()`
   （不进则守恒式恒真而无信息）；`_wire_totals`（预取摘要读它）**不含** failed。**4xx 不入账**：
   鉴权/归属/队列拒绝是**确定性的答案**，不是传输失败。

### 口径红线（M3 的「只做可读性」）

`BodyTimeoutError(TimeoutError)` 挂 `partial: bytes` / `got` / `total`，**只**为让上游读出「这一截收了多少」。
⚠ HEAD 无 Range 续传（本文件 §51［plan §8 三条开放问题］的**立项门槛没动**）⇒ 半截字节**仍然作废**，异常文案与日志
不许出现「续传起点」字样；也**不**把超时挪进重抽路径（重抽是「幂等 GET + 换连接」，超时是
「退避重试」）。

### 落点 / 旋钮

- 代码：`remote/http.py`（`BodyTimeoutError` / `_recv_some` / `_read_body` 窗采样 / `_get_with_retry`
  的 `_wire_note_failed`）· `remote/tailscale_boot.py`（孪生三处）· `remote/wire.py`
  （`WIRE_REROLL_PROBES` / `_reroll_decision(remaining=)` / bucket `failed` / `_wire_note_failed` /
  `_wire_flush`）· `remote/job_round.py`（M7 一行）· `remote/worker.py`（重导出两个新符号）·
  `tools/wire_report.py`（phases 行解析 + 聚合 + `T_fail` 渲染）。
- 新旋钮：`WIRE_REROLL_PROBES = 2`（worker 侧）/ `BOOT_REROLL_PROBES = 2`（引导侧），**同值同义**；
  调回 `1` = 退回「单窗即断」（`read1` 保留）。
- 日志形状：`… job j1: wire payload=… reroll=1(wasted 0.50MB) failed=300.0s/0.75MB(n=1) wait=…
  … phases in=2.1s out=0.0s ppo=27.6s failed=300.0s other=43.7s wall=373.3s overlap=0.0s`。

### 测试与门禁（2026-10-13 实测）

新增/改写 15 例（**先在未改动代码上确认红**，AGENTS §7）：`tests/remote/test_body_transfer_guard.py`
（read1 parity / 不等满定量 / ≤2×idle 内动手 / 两连慢窗才断 / 单慢窗不断 / 超时带字节）·
`tests/remote/test_wire_reroll.py`（时间窗采样 + 两连窗 / `remaining` 窗口口径 / `failed` 入账 /
被挤走也入账）· `tests/remote/test_boot_wire_guard.py`（引导侧孪生同数字 + read1 回归）·
`tests/remote/test_prefetch_adaptive.py`（M7 正反面）· `tests/remote/test_wire_report.py`（新字段 +
**旧日志无 `failed=` 照样聚合**）。改写既有判据两处（显式，不静默删）：
`test_read_body_probes_only_its_first_chunk`（「一次 ⇒ ≤1 块」→「≤2 窗」）与
`test_slow_draw_is_rerolled_then_succeeds`（作废量改窗口径）；
`test_reroll_is_capped_and_the_last_attempt_always_transfers` **未动**（R4 本轮不改）。
门禁 `bash tools/githook/nn-python-gate.sh` **绿**（ruff + mypy + pytest `tests/` + `e2e/`，41s）。

### 本轮明确不做（记录，不是遗漏）

- **R4**：最后一次尝试（`attempt == attempts` 或 `rerolls` 用尽）必然硬传 —— 有 Range 之前这是对的
  （慢链路不该变成「永远下不完」），现场那次 ≈304 s 属它。
- **R5**：单通道（`--bulk-conns 1` 现场）把 P1 的病态长占变成 P2 的连带损失 —— 属调度面，另开刀。
- **R7**：失败样本不进 `_note_rate` ⇒ 阈值只被「好签」抬高（参照只抬不降）。只挪调用点是空操作，
  真做需新常量（衰减）或新语义（失败样本可下调参照）+ 真机读数。
- **反向约束**：**不引入**「重抽无收益即停」型判据 —— 在无 Range 的当下重抽的浪费是**实打实**的
  （半截作废），任何「重抽成本趋零」的论证都必须先把 Range 落地（本文件 §51 的门槛：
  单会话 Σwasted ≥ 一份 payload 或单次预取作废 ≥2MB 才立项，`plan/transfer-residual.plan.md` §8）。
- **真机复测未取**：本条收益（现场 343.5 s → 推演 ≈20 s）是**单次现场反推 + 缩放探针**，不是分布；
  任何 A/B 必须**配对 + ≥10 job + 报 p50/p90**（链路 44× 双峰），且需下次真机 log 复核。

---

## §88 C1 `code.zip` 按角色裁剪：量法换成「入口 import 闭包」，2.796 MB → 1.221 MB（2026-10-13）

§80 的「未做 / 未取 ⑤」欠的账。当时的门槛是「要先量一次冷启动里真正被 `import` 的模块占包体多少」——
本节的量法就是这句话的字面实现：**从云端节点的入口做 import 闭包**，闭包之外的目录整棵可排。

### 判据（可复跑的静态证据）

入口取 20 个（`remote.offline_boot` / `remote.plan_run` / `remote.run_loop` / `remote.worker` /
`remote.remote_worker` / `remote.remote_worker_serve` / `remote.worker_server` / `remote.worker_proc` /
`remote.train_core` / `remote.notebook_boot` / `remote.notebook_runtime` / `remote.rollout_node` /
`remote.bc_job` / `remote.offline_deliver` / `remote.offline_eval` / `remote.result_upload` /
`remote.push_bootstrap` / `worker.iter_rollout` / `worker.iter_job` / `worker.cli` / `worker.cmd`），
按 `ast` 抓全部 import（含函数内延迟导入）做 BFS。

**闭包只落到 `biz` / `common` / `remote` / `worker` 四个顶层包**。旁证：
`remote/` `worker/` `common/` 里 `from hub` / `from trainer` / `from tools` / `from e2e` **零命中**
（只有三处 docstring 提及）；`remote/bundle.py:342` 早就写着云机续跑「不需要 hub、不需要仓」。

### 排除表（`remote/hub_client.py::pack_code_zip` 的 `_exclude_dirs` / `_exclude_files`）

| 排除 | 压缩后 | 判据 |
|---|---|---|
| `curricula/` | 719 KB | 云端加载的是**随包下发的课程快照**（`remote/train_core.py:196-201` 把 `manifest["course"]` 写进 `job_dir/course.jsonc` 再 `load_course`）。全包最大单项。 |
| `trainer/` | 360 KB | 云端用 `remote/run_loop.py` **顶替**它；本机训练循环。 |
| `hub/` | 215 KB | hub 服务端只在本机跑。 |
| `e2e/` | 138 KB | pytest 端到端用例（＋它自己的 `conftest.py`）。 |
| `tools/` | 135 KB | 本机运维脚本；唯一引用 `remote/colab_bc.py:81` 是**本机启动器**（cwd = 本仓）。 |
| `ladder/` | 2.6 KB | 阶梯账本 + 计划，本机 `biz/ladder_*` 读。 |
| 根 `conftest.py` | 6.7 KB | 只被 pytest 加载（`tests/` 早已排除，但根目录那份不住任何被排除的目录里 ⇒ 之前一直白进包）。 |

**2.796 MB → 1.221 MB（214 文件，−56%）**，闭包恰好 = `{biz 13, common 31, levels 26, remote 41, worker 103}`。

### ★ `levels/` 不许排（唯一的反例，也是本条最容易被"顺手"搞错的地方）

课程文件里的 `"level": "<名>"` 引用**没有**被内联进快照：`trainer/bc_loop.py:695-696`
（`course_bytes.decode()`）、`remote/bundle.py:167-169` 都是原文入包。云端 `train_core.py:201`
的 `load_course(job_dir/course.jsonc)` 于是会走
`biz/course_resolve.load_course:84-111` → `resolve_level` → **`LEVELS_DIR/*.jsonc`**。

把 `LEVELS_DIR` 指向空目录实测（全 181 门课程）：**137 失败，新增 131 个 `FileNotFoundError`**，
含现行 x20 线（`curricula/x20-floor.jsonc` → `level: ladder-c20-lives1`）。
而 `levels/` 只有 26 文件 / 70 KB 原始 / **15 KB 压缩** —— 为 15 KB 冒 131 门课的风险不划算。

**残余依赖（已知、可接受）**：`curricula/` 在云端只剩一条窄路径 —— 课程 `gates` 里**按名引用另一门课**
（`biz/course_spec.py:448-450 _resolve_courses` → `resolve_course` → `CURRICULA_DIR`）。
全 181 门实测只有退役的 `c6b-margin` 一门踩到；将来若有课程这么写，会在云端 `load_course` 响亮
报 `FileNotFoundError`（不是静默）。

### 验证

- `tests/remote/test_hub_client_code_zip.py`：`KEEP` 改成**精确集合相等**（含 `levels/arena6.jsonc`
  —— 硬依赖反回归），新增 `ROLE_TRIMMED` 逐条断言 + `test_role_trim_drops_local_only_dirs_but_keeps_levels`；
  点目录那两条原样保留。27 passed（含 `test_code_snapshot.py` 与 `test_common_layer` 的 common 包用例）。
- 真仓跑一遍 `pack_code_zip`：`code.zip: 214 files, 1220660 bytes`，无 `e2e/hub/ladder/curricula/tools/trainer`
  泄漏、`levels/` 26 个全在、根 `conftest.py` 不在。
- ⚠ **`hub/smoke_loopback.py` 不是这条改动的哨兵**：它给假云机设了 `PYTHONPATH=ROOT`
  （`:202`），所以即使包里少模块也照样 import 成功 ⇒ 「冒烟绿」不等于「裁剪没排错」。

---

## §87 plan A/B/C 落地：Range 断点续传 · 上传让路点 · 控制面死线与 P0 指标解耦（2026-10-12）

§86 只治了「判据误报」与「无收益还抽」，把三件**结构性**的事留在了 `plan/transfer-jitter-tolerance.plan.md`
（A→B→C）。本节是那三项的落地记录。

### A · payload GET 的 Range 断点续传（重抽的代价从 256KB 降到 0）

| 面 | 改动 | 落点 |
|---|---|---|
| hub | `/jobs/{id}/payload` 认 `Range: bytes=N-` ⇒ **206** + `Content-Range: bytes N-(len-1)/len`；`_bytes` 无条件带 `Accept-Ranges: bytes`；起点不可满足 ⇒ **回落整份 200**（不是 416） | `hub/blob.py::parse_range/_get_payload` · `hub/http_face.py::_bytes` |
| worker | 重抽时把已读字节并进累积缓冲、下次请求带 `Range`；服务端回 **206** 就拼起来（`parts`），回 **200** = 它忽略了 Range ⇒ 按整份重来并**如实记 wasted** | `remote/http.py::_request/_read_body/_get_with_retry` · `remote/wire.py::WireSlowError.partial` · 新 `_wire_note_resend` |

**三个口径必须分开**（`_read_body(offset=…)` 的注释是权威）：① 进度与「共 N」用**累计**（人看的
是整体进度）；② 完整性判据只比**本段**声明的 `Content-Length`（累计口径会把每条正常的 206 都误判成
「被截断」）；③ 速率与「预计剩余」用**本段**（前缀不是这次传的，算进去会虚高）。

**记账口径的变化**：一次重抽**不再**默认记 `wasted`（断连那截被续用）；只有「服务端忽略 Range」
才记（新函数 `_wire_note_resend`，**只加 wasted、不加重抽次数** —— 次数与浪费是两个事实）。
判据：真机重抽轮的 `wire` 行应出现 `reroll=N(wasted 0.00MB)`。

**兼容**：worker 先升（老 hub 回 200 ⇒ 走「忽略 Range」那条，行为=今天）；hub 先升（老 worker 不带
`Range` ⇒ 一直走整份 200）。两边都不需要同时升。

### B · 上传的让路点（result POST 不再是「零让路窗口」）

`pace` 原先只接在下载侧（`_read_body`），result POST 的 body 由 urllib **一次 sendall** ⇒ 整个上传
窗口里 bulk 侧零让路点（真机：21.6s 上传窗口内 `acquire failed` 12s 超时）。

做法（**不动代理装配**）：把 body 交成分片**生成器**（`_paced_body`）+ **显式 `Content-Length`**，
让 urllib/`http.client` 一拍一片 `sendall`，片间调 `pace()`。⚠ 关键陷阱：**不给 Content-Length 时
`http.client` 会改用 `Transfer-Encoding: chunked`，而 hub 只认 Content-Length**（它会一直等满声明
的字节）—— `test_big_upload_carries_an_explicit_content_length` 就是这条的唯一拦路判据。
`post_result` 早就在传 `pace=_bulk_pace(_tok, BULK_P1_CRITICAL)`（`job_lifecycle.py:590`），
所以**调用点零改动**。≤一块的小 body 不包装（逐字旧行为）。

### C · 控制面死线自适应 —— 先把 P0 指标解耦，再放宽

**病**：`CONTROL_TIMEOUT_SEC=6.0` × `CONTROL_ATTEMPTS=2` 在「bulk 占着链路」时是必死判据。

**为什么不能只放宽**（本轮的前置发现）：控制面请求的**墙钟**同时喂 `bulk_sched._p0_ms`，而
`yield_worth_it()`（阈值 `YIELD_GIVEUP_P95_MS=10_000`）用它的 p95 判「让路买不回来 ⇒ 降为 never」，
其前提是「P0 从不排队 ⇒ 尾部只能来自链路本身」⇒ 把「我们**允许**它慢」的等待记进去，只会让自停
判据**更早关掉让路**（自伤）。

**做法**：`bulk_sched.control(sample=False)` —— 仍然计入在途（让路照旧生效），但**不进**分位表；
`_request` 在 `control_path ∧ 非流式 ∧ _BULK.inflight()>0` 时把死线放宽 `CONTROL_TIMEOUT_BULK_FACTOR=2.0`
倍，并把尝试次数收成 1 ⇒ **最坏阻塞与旧行为持平**（旧 6s×2，新 12s×1），但这一次有机会排队完成。

### 判据（真机，下一轮取数）

① 重抽轮 `wire` 行 `wasted` 恒 0（`reroll=N(wasted 0.00MB)`）；
② 上传期间不再出现 `acquire failed: The read operation timed out`；
③ `p0_p95` 不因放宽而抬升（放宽的那些样本被排除在分位表之外）；
④ hub 侧 `record_payload_sent` 的累积值 < 文件长度 × 轮数（续传省下来的量）。

### 测试

`tests/hub/test_payload_range.py`（新：`parse_range` 表 + 206/200 两条分派 + 计账按实际字节）·
`tests/remote/test_wire_reroll.py`（夹具改成「带 `partial` + 回 206」的 Range 服务端；新增「忽略
Range 如实记账」）· `tests/remote/test_body_transfer_guard.py`（+3：分片让路 / 显式 Content-Length /
小 body 不包装）· `tests/remote/test_bulk_sched.py`（+1：`sample=False` 不进分位表）。

## §86 抖动是常态：给「坏签判据」加迟滞与衰减，并让重抽抽了没用就停手（2026-10-12）

**触发**（kaggle ppo worker 真机 log，2026-10-12，用户口径原话：**「网络抖动，是很常见的事情！」**）：
同一会话内链路 3 秒内从 **3,089 KB/s** 掉到 **79 / 51 KB/s**（随后 2.4MB payload 用 16s 传完，
150KB/s）。三条"错误"全是**防线把常态当异常**的结果，而不是链路故障：

```
14:24:55  wire: re-roll #1/3 payload: 实测 79 KB/s < 阈值 772 KB/s（按此速率剩余 26s）
          ——断开重发（已收 262144 bytes 作废）
14:25:03  payload 下载中 0.25 MB / 2.30 MB (10%) 用时 5s（51 KB/s）   ← 重抽后更慢
14:24:44  acquire failed: The read operation timed out — retry in 5.0s
14:25:06  prefetch 上报失败（TimeoutError … control_pool.py:139 conn.getresponse()）
```

### 三条机理（都不是"网不好"）

1. **参照速率是会话高水位、只升不降**：`_min_rate() = max(80KB/s, _BEST_RATE/4)`
   （`remote/wire.py`），而 `_note_rate` 只抬不降 ⇒ 一次 3MB/s 的幸运样本把门槛钉在
   **772KB/s**（= 3,089/4），此后任何正常回落都被判成坏签。**有噪声的输入 + 无迟滞的阈值 =
   必然误报**。
2. **误报的动作是"丢弃已收、从零重来"**：重抽的账单是**一整块 256KB + 一次建连**，而 hub 侧
   **完全没有 Range 支持**（`nn-training/hub/` 里 grep `Range|206|Content-Range` 零命中）。
   抖动下重试是常态 ⇒ 重试的代价必须趋近 0，现在是 256KB/次。真机证据：重抽前后 79 → 51 KB/s，
   **抽了更差，却还会照预算继续抽**。
3. **控制面与 bulk 的失败代价会叠加**：`CONTROL_TIMEOUT_SEC = 6.0` × `CONTROL_ATTEMPTS = 2`
   = 12s，然后 `worker.py` 再 `time.sleep(poll_sec)` 5s ⇒ 一次抖动换来 ~17s 空转。而
   `control_pool.py` 的设计注释明写「**失败不退避**」——**实现比设计多赔 5s**。
   两次超时**2/2 都落在 bulk 在飞窗口内**（上传 21.6s / 下载 18s）：上传的写体没有让路点
   （`pace` 只接在 `_read_body`，`http.py:349` 的 urllib 一次 sendall），下载侧的总让路预算是
   **单条传输 5s**（`worker.py` 装配）⇒ 长慢传输后半段控制面只能硬等。

### 本轮落地（四条，全部有测试钉住）

| # | 改动 | 落点 |
|---|---|---|
| 1 | **参照速率带迟滞与衰减**：更好即抬（恢复瞬时），连续 `WIRE_RATE_STALE_SAMPLES=2` 个非更好样本起，每多一个慢样本乘 `WIRE_RATE_DECAY=0.5`，直到落回 `WIRE_MIN_RATE` 地板 | `remote/wire.py::_note_rate/_ref_rate` |
| 2 | **探针迟滞**：连续 `WIRE_REROLL_PROBES=2` 个点都慢才断连（原先只判首块一次）；浪费上界从一块变两点，**仍然有界** | `remote/http.py::_read_body` |
| 3 | **重抽无收益即停**：换连接后的速率没有比上一次高 `WIRE_REROLL_GAIN=1.25` 倍 ⇒ 判定为链路整体降速，停止重抽、按当前速率传完 | `remote/http.py::_get_with_retry` |
| 4 | **控制面首败不退避**：连败计数 `_acquire_fails`，首败立即重试、连败才退避（12s 已经等过了，再睡 5s 是把抖动放大） | `remote/worker.py::worker_loop` |

判据口径：`WIRE_MIN_RATE = 80KB/s` 地板与 §22 的坏签重抽本体**都没删**（那有实测依据：
13.5 KB/s 的连接，3 秒后另一条 ≥120 KB/s）；本批只加**迟滞**与**收益判据**。文本断言 FORM 基线
不变（1445：新用例一律用行为判据——抽几次 / 有没有传完——不拿日志措辞当判据）。

### 明确留到 plan 的三项（`plan/transfer-jitter-tolerance.plan.md`）

- **A · payload GET 的 Range 断点续传**（收益最大）：让重抽的 `wasted` 恒为 0。**前置**：先定
  `payload_sha256` 的校验口径（完整字节 vs 分片）。
- **B · 上传的让路点**：result POST 的写体零让路能力 ⇒ 上传窗口内控制面裸奔。难点是代理装配
  （urllib 现在是替我们做 proxy 的），动它之前先补 parity 用例。
- **C · 控制面死线自适应**：**不能直接放宽** —— 控制面请求的墙钟同时喂 `bulk_sched._p0_ms`，而
  `yield_worth_it()`（`YIELD_GIVEUP_P95_MS = 10_000`）用它的 p95 判「让路买不回来 ⇒ 降为
  never」⇒ 放宽死线会抬高 p95、**反而更早关掉让路**（自伤）。前置：先把指标口径与"放宽后的等待"解耦。

## §85 撤销 prefetch staged 的 256MiB 字节闸：那条闸从没生效过，还把整档关掉了（2026-10-12，实机读数）

**触发**（colab 真机 log，2026-10-12）：§84 落地当天，prefetch 行连续打出

```
prefetch 8ce76034: 解包 325.7MB 超 staged 预算 256MB —— 退回字节形状（保留 payload.zip）
prefetch 94d22f5d: 解包 299.6MB 超 staged 预算 256MB —— 退回字节形状（保留 payload.zip）
```

**读数**（这份数据 plan §2.5 一直在等，等到了）：

| payload（压缩） | 解包后 | 膨胀比 | 结果 |
|---|---|---|---|
| 3,049,376 B | 325.7 MB（70 shard，~4.9MB/shard） | **≈112×** | 退回 zip |
| 2,564,244 B | 299.6 MB（66 shard） | **≈122×** | 退回 zip |

本会话 **3/3** 次预取全部退回 ⇒ §84 的 P1（预取解包）**一次也没生效**：plan §7 判据①要求的
`解包 aMB → bMB / k shard / t s` 在日志里**零次出现**，取而代之的是 job 准备行里的
`解包=1.1s → 70 shard（CPU，不含传输）` ⇒ 解包仍留在关键路径，命中轮只省了下载（3MB/3.6s）。
`PREFETCH_STAGED_BUDGET_BYTES_DEFAULT = 256MiB` 为什么是这个数：它没有任何依据 —— plan §2.5 明写
「plan 不给数字、先量再定」，并警告不能用 `job_fs.py:56` 的 c6b 单 job ≈280MB 外推（**另一门课**）；
但 `plan:369` 的评审回执还是取了「比 280MB 小一点」的 256MiB，而 DECISIONS:4960 的剩余待办
（「解包后体积常数 —— 真机量」）一直挂着没取数。

**撤销的三条支撑理由（一条都不成立）**：

1. 「解包后体积未知 ⇒ 需要单份上界」——体积**就在同一个函数里量得到**（`prefetch.py::_unpack_into`
   的 `_tree_bytes(tmp)`，就在否决语句的上一行）⇒ 拿一个从未量过的常数去否决刚量到的真数，
   是把测量结果丢掉，不是设上界。
2. 「它同时是 staged 总预算」——`unpack_n` 缺省 = 1 ⇒ staged 在册**至多 1 条** ⇒ 常数的
   「总预算」那半边**永不可达**；真正干活的只有单份否决，而它的唯一效果是让 `prune` 那条
   「全池按最旧丢」的混账淘汰分支永不触发 —— 为一个坏分支而关掉一整条特性（自证循环）。
3. 「否则 280MB 级课程会合法留在盘上」——退回 zip 之后同一份字节仍在**必走路径**上被解包进
   `job_dir`（`remote/download.py::_ensure_payload`，**零体积检查**；该模块唯一的体积上限
   `CODE_CACHE_MAX_BYTES` 只管 `code.zip`），而 `JOB_DIR_KEEP = 2` 让它合法长驻；staged 的搬入
   是 `rename` 不是复制 ⇒ 那道闸**不保护磁盘**，只决定那 300MB 落在哪个目录。真正的磁盘大头
   （2×~300MB job 目录 + 256MB code cache）从头到尾不在它的管辖内。

**决定（D-revert）**：删掉字节闸与 `PREFETCH_STAGED_BUDGET_BYTES_DEFAULT`。盘上的量改由
**条数 × 实测体积**约束 —— **条数是配置整数**（`PrefetchStore.staged_max`，缺省 = 预取槽位数
`PREFETCH_DEPTH_DEFAULT`；`worker.py` 传 `max(prefetch_depth, prefetch_unpack)`），**体积只记账**
（`_tree_bytes` → `meta.json` / `stats()`）。单位为什么是**槽位**而不是每轮解包份数：解包份数是被
`pick_candidates(held=…)` **去重后**的前 N 份 —— 上一轮 staged 的那份还在册时它会被跳过，于是每轮
新解一份、条数跨轮累加；要限的正是这个累加面，它的天然单位就是「愿意同时持有几个候选」。（第一版
把上限写成 `= prefetch_unpack`（1），当场被既有用例打红：两份 staged 共存是既有口径，见
`test_prefetch_adaptive.py::test_a_staged_hit_counts_the_same_in_the_white_bytes_ledger`。）
`prune` 同步改写：staged 超条数**只丢最旧的 staged 条目**，绝不拿 zip 候选偿债（两者量纲差 ~100×
—— 3MB 压缩 vs 300MB 解包 —— 混在一处比大小必然误杀；旧实现靠那条已撤销的上界才「永不可达」）。
zip 那本账（64MB、按最旧丢、仅剩一份也保留）**逐字未动**。

**判据（真机，下一轮取数）**：prefetch 行出现 `解包 aMB → bMB / k shard / t s`（= 判据①终于有读数），
且该 job 的准备行 `解包=` 掉到 ~0.0–0.1s；`other=` 比 `--prefetch-unpack 0` 的相邻会话低 ≥2s。
不达标 ⇒ `--prefetch-unpack 0`（**真**旧行为），此时 `prefetch/` 只剩 zip（~3MB）。

**落点**：`nn-training/remote/prefetch.py`（常数 / `__init__` / `_unpack_into` / `prune` / `stats` 注释）·
`nn-training/remote/worker.py`（`PrefetchStore(..., staged_max=max(prefetch_depth, prefetch_unpack))`）·
`tests/remote/test_soft_hold_prefetch.py`（删「超上界退回」用例，换成「体积不设闸只记账」+
「staged 超条数只丢最旧 staged」）。文本断言 FORM 基线不变（1445：删 1 加 1）。

## §84 预取顺手解包：把「解包」从关键路径搬到上一轮 PPO 上（2026-10-12，plan/prefetch-stage-unpack）

**触发**（aistudio 真机 log，2026-10-12）：§80 砍完传输税之后，`in=` 已降到 0–3s、`out` 与 PPO 重叠、
`p0_p95` 1.9s ⇒ 链路**不再是病灶**。剩下两个口袋：**PPO 32–35s（75–85%）** 与 **本地准备 3–13s**；
其中最大的一块是**解包**（1.8–4.3s/轮，首包 11.8s = 6.76MB / 168 shard，70ms/shard 含进程内首次冷启）。

**病根**：软持有预取（P2，§64）只把「下载」叠到了上一轮的 PPO 上，**「解包」这半场仍在关键路径**
（`job_round.py` 只下不解、`download.py::_ensure_payload` 里才解）。换算关系是**随 bytes/shard 走**、
不是随文件数：2.48MB/68 shard = 26ms，2.70MB/294 shard = 11ms。

### 三刀

| 档 | 改动 | 收益 |
|---|---|---|
| **P0** | 准备段计时补齐：课程解析 / 建模型 / 载权重与 opt restore / kickstart ref / **cache prune**（`train_core` + `download`） | 不是省时间，是**选型前提**：一行 `准备完成` 能读出各段分布（⚠ 「装载」早就有了，旧稿把它当缺口是错的） |
| **P2** | 删掉预取对 payload 的 **blob_cache 副本**（纯死写） | 每 job 少写 2.5–2.7MB 到最慢的那块盘（首包 6.8MB），压缩字节写盘 3 份 → 2 份 |
| **P1** | `store(unpack=True)` 在预取线程里解好 ⇒ `take()` 只交 `staged_dir`，**搬入唯一一次**（在 `_ensure_payload`） | 命中被 take 的那份，解包已不在关键路径 ⟹ 稳态 `other=` 应降 ≈ 解包那一段（2–4s） |

### 关键设计（三条都是评审纠出来的）

1. **搬入点唯一且后置**：`take()` **不碰 job 目录**（只把暂存路径交出来 + 记 `_handoff`），搬入只发生在
   `_ensure_payload`，而它晚于 `run_job` 的 `_result.json` **复用检查** —— 否则「算完只差重传」的缓存会被
   `rmtree` 吃掉、静默重烧一整轮 PPO（`JOB_DIR_KEEP=2` 与重领幂等路径正是为它存在的）。
   孤儿由 `release_handoff()`（`run_one_round` 的 `finally`）+ `prune()` 的清残壳两层兜。
2. **形状分派**：`has()`/`take()` 同时认 `shards/` 与 `payload.zip`；`store()` 的**默认是「不解包」**
   （`unpack=False` = 旧行为逐字）⇒ `--prefetch-unpack 0` 是**真**回退档（只认 `shards/` 会把这一档打成 0 命中）。
3. **P3 不做**：旧稿「`_CACHE_DIRTY` 标志 ⇒ 纯命中轮不扫缓存树」被事实废掉 —— `_cache_produced_weights`
   与产物 opt tar **每轮都真写新 sha** ⇒ 标志恒真 ⇒ 照旧每轮全扫（零收益）。真要做只剩「体量门」，
   先量到 `cache prune ≥0.15s/job` 再谈（量级重算后更可能只有 10–60ms）。

### 落点 / 旋钮

- `--prefetch-unpack N`（缺省 **1**）：只解 peek 顺序的**前 N 份**（风险闸：白解包的 CPU 被限在「每轮最多 N 份」）。
- ~~`PREFETCH_STAGED_BUDGET_BYTES_DEFAULT = 256MiB`：staged **单份上界 + 总预算**（与 zip 那本 64MB 账分开算）。
  单份上界必须存在：`job_fs.py` 那个「仅剩一份也保留」的既有规则会让一份 280MB 级课程**合法地**留在盘上。
  真机读数（`解包 aMB → bMB / k shard / t s`）落地后再定这个常数。~~
  **⚠ 2026-10-12 撤销，见 §85**：这个数从没依据、也从没生效（每份实解 300–330MB > 256MiB ⇒ 100% 回退）。
  现状 = staged 只按**条数**（`staged_max` = 预取槽位数，缺省 3），体积只记账。
- 解包产物用 `shards.tmp → shards` **原子改名**提交（半成品永远是 `.tmp`）；解包失败**只降级不报错**
  （预取失败不是失败，绝不进 `ProtocolError`）。~~「超上界」那半条降级路径已随 §85 撤销。~~
- `PayloadLanded.payload_bytes: bytes` → **`payload_nbytes: int`** + 新字段 `staged`（staged 路径上**没有字节**，
  旧字段名会让人以为能 `len()`；worker 两处 wire 账只读长度）。
- staged 形状**没有字节级 sha 复校**（没有字节）⇒ 完整性链 = store 的 peek sha 校 + job_round 的
  claim manifest sha 校 + 原子改名 + D14 血缘；残余风险（落盘后被外力改）与今天 `job_dir` 里那份相同，**记在案**。

### 判据 / 回退

真机（用户跑，agent 不起训练）：≥6 个 job 的 `准备完成` 行 + prefetch 行 + wire 行。
① 预取行出现 `解包 aMB → bMB / k shard / t s` 且该 job 的准备行标「预取时已完成」；
② 稳态 `other=` 比对照轮（`--prefetch-unpack 0` 的相邻会话）**低 ≥2s**；
③ 同期 `ppo=` 与本 job 的 `解包=` **不劣化 >5%**（单线程 lzma 会抢 CPU —— 这是本 plan 的主要风险）；
④ `blob_cache/` 下没有 payload sha、压缩字节写盘 3 份 → 1 份。
任一条不达标 ⇒ `--prefetch-unpack 0`（**真**旧行为）。

### 测试 / 回归闸

`tests/remote/test_soft_hold_prefetch.py`（+2 大组）：staged 落盘形状与 meta、`take()` 不碰 job 目录、
`release_handoff` 收孤儿、`prune` 清 `.tmp`/残壳、双预算两本账（**§85 起：zip 账按字节、staged 账按条数**）、
解包失败降级（~~超上界降级~~ 已随 §85 撤销）、
worker_loop 端到端交棒、**`_result.json` 复用先于搬入**（P0-3 的行为闸）；
`tests/remote/test_prefetch_adaptive.py`：staged/zip 在自停账上等价、形状分派、`unpack_n=0` 只解 head；
`tests/remote/test_download_split.py`：三分支 + `_scan_shard_dirs` 与解包器**等价性对照** + `payload_nbytes` 口径；
`tests/remote/test_job_fs_split.py`：`prune_job_dirs` 调用点数（搬入路径不许漏）。
⚠ 文本断言护栏抬 FORM 一格（1442 → **1445**，+3）：三条**降级路径的日志行**（解包失败 / 超上界 / 暂存不在
⇒ 回退关键下载）——plan §9「不静默」要求的那一行**就是**交付物；同批 4 条字典成员判据已改写成
`set(...) == {…}` / `get(...) is None`（零文本命中）。理由写在 `tests/test_source_text_assert_budget.py` 模块头。

---

## §83 离线腿起点 checkpoint 的 `it` 错位：起点单源化 + 播种先于补传 + 补传 409 冲突闸（2026-10-12，plan/offline-start-checkpoint-it-collision）

**触发**（x24-stack5 事故，2026-10-11）：自主 worker 领课之后，**it1 的真训练结果永不到 hub**。
现场（`tmp/x24-stack5/remote-jobs/offline/0805a8f36a305708/`）：`it-000`/`it-001` **sha 相同**
（`551d7846…`）= 同一份起点被铺了两格（`it-001` 的 mtime 还**早** 1.177s），`it-002` 才是第一份真结果；
hub 账本前两行是 rowless 的 `it=1` / `it=0`（`opt_bytes=0`、无 `agg`）。

**根因（四条独立并存）**：

* **A 起点定位有两份实现**：`remote/bundle.py`（旧 `:368`）按 `idx["it"]` = `manifest.it` 铺
  `it-{manifest.it}`，而 `remote/plan_handoff._seed_start_checkpoint` 按 `plan["start_it"]` 铺
  `it-{start_it}` ⇒ 同一份起点两个源、两格。契约（权威表述 `trainer/loop_export.py:166-169`）：
  **`plan.start_it` = 已完成的那一轮**、**`manifest.it` = 本 job 要跑的第一轮** ⇒
  不变式 **`manifest.it == plan.start_it + 1`**（两个字段**本来就差一**，不是同一个数）。
* **B 守卫断言把错误关系固化了**：`plan_handoff.py:121` 的「`plan.start_it != manifest.it` ⇒ 拒收」
  会拒收**每一个**合法包；它没炸出来只因为它**没有生产调用者**（唯一调用者 `run_plan_job`
  2026-09-25 退役），而测试夹具造的恰是 `manifest.it == plan.start_it` ⇒ **断言与假夹具互相印证了
  一个错误的世界模型**，真包里的差一永远照不出来。
* **C 补传腿认不出起点**：`pending()` 的判据只有「目录名 `it-*` + 有 `weights.json` + 不在记账里」
  ⇒ 起点（`ArtifactStore.checkpoint(row=None)`）与真轮次**完全不可区分**，于是被当成 it1 推上 hub。
* **D 播种晚于补传腿启动**：`open_run_context` 里 `deliverer.start()` 在 `_seed_start_checkpoint`
  **之前** ⇒ 首扫看到的是「铺到一半」的目录（事故里它扫到的正是 `bundle.py` 留在 `it-001` 的那一份：
  hub 账本 `ts(it1)` 早于 `ts(it0)` 1.176s，与两目录 mtime 差 1.177s 逐毫秒对齐 ⇒ **不是**排序问题）。
  再叠上 **hub 首写锁定**（只看「`weights.json` 存在」）+ **advance 分支不看三件齐全**
  ⇒ 假 it1 被锁死、真 it1 重推被判 duplicate（**= 成功**）静默丢弃，活动权重还被推到起点。

**落地（D1=A 起点永不回传 / D2=锁定不动但区分 rollout-only / D3=A 断言抽函数在装配点 / D4=A 一起修）**：

* **S1 起点单源化**：删 `remote/bundle.py` 的起点铺设块（含 `opt.tar` 复制）与返回值里的 `it` 键
  （零读者）⇒ 起点只由 `_seed_start_checkpoint` 铺，`import_bundle` 只负责解包。同时补上
  **包根 `opt.tar` 回退**（`:621-624`）——那条复制删掉后它成了起点动量的唯一落点，漏了就是云上 Adam
  黍黍归零（静默精度回归）。
* **S1b 播种先于补传腿**：`deliverer.start()`（连同启用日志）挪到 `_seed_start_checkpoint` 之后
  ⇒ 「首扫永远看到一个自洽的产物目录」是**结构性质**，不靠上游判据兜。
* **S2 断言归位 + 判据改对**：抽 `_assert_plan_manifest_aligned`（判据改 `+1`），在**唯一装配点**
  `open_run_context` 与 `verify_plan_file` 各调一次 ⇒ 矛盾包在**任何落盘之前**当场拒收。
* **S3 起点永不回传（判据在客户端）**：新增 `_ledger_its()`（账本轮次集，按文件 `(size, mtime_ns)`
  惰性失效——`pending()` 每拍被调而账本可达 MB 级），`pending()` 与 `_sync()` 的重投集都过它。
  不变量 = **「账本里有这一轮的行」⟺「真轮次」**（起点是**全仓唯一**不收 `row` 的 `checkpoint()` 调用）
  ⇒ 不需要指纹、不需要 `start_it`、不需要 `plan.json`（hub 侧目录里根本没有 plan.json，
  且起点落盘后与真轮次不可区分 ⇒ **判据只能在客户端**）。旧草案的 `it <= start_it` **被否**：
  本事故冒充的正是 `it-001 = start_it+1`，它抓不到；且它更宽，会压掉跨腿复用目录里更早的合法轮次。
* **S4 hub 冲突闸 + 客户端配对**：`store_offline_artifact` 里已存在且**字节相同** ⇒ `duplicate`（幂等，
  仍回 200）；**字节不同 ⇒ `conflict`**，由 `hub/offline.py` 透成 **409**，且必须在 `merge_eval_rows`
  **之前**返回（否则本次的 eval 行会被并进 hub 上那一份**不同**的权重 = 伪造读数）。客户端侧把 409
  从 `ok` 元组**摘出来**、走 `_reject_round`（带权重指纹、跨会话生效）——只改 hub 会让新闸被静默吞掉
  （旧码 `offline_deliver.py:819-823` 把 409 记成「已投递 = 成功」，日志还写「幂等」）。
* **S6 第三处语义混用**：`plan_run._combined` 的 `artifacts["start_it"]`（值其实是 `manifest["it"]`）
  改名 **`anchor_it`**（零读者，改名无旁开销）；`worker/plan.build_plan` 的文档串纠错（
  「`it` = 本 job 要跑的**上一轮**」，旧文案写「本 job 自己那一轮」——本家族 bug 的语境之一）。
* **S9 advance 闸**：`_land_offline_round_extras` 的推进分支加「该轮必须带真账本行」；判据看**请求体**的
  `row`（落盘后的 `row.json` 无论真假都存在，反推不出来）。与 S3 的客户端判据共用**同一条不变量**，
  免得两处各写一份又漂移。

**守卫**：`tests/remote/test_offline_deliver.py`（+4：409 端到端「不覆盖、不并账」· **客户端 409 = 内容拒收**
（`artifacts` 不含它、`rejected` 带指纹落盘、不停腿、本会话不重试）· 无账本行的 `it-NNN` 不上行 ·
无账本行不推进活动权重（含「带行必须推进」的反例））· `tests/remote/test_run_loop.py`（`_prepare`/`_manifest`
夹具改成真实契约 `it = start_it + 1`；新用例 = 拒收 `manifest.it == plan.start_it` 的包 + 拒收发生在任何落盘
之前 + **正对照**（只换回合法值 ⇒ 起点落在 `it-{start_it}`））· `tests/remote/test_bundle.py`
（导入不铺任何 `it-*` · 起点在 `it-{start_it}` 且带 opt · 账本不含起点那行）· `tests/remote/test_plan_handoff_split.py` /
`tests/remote/test_offline_eval_wiring.py` / `tests/worker/test_volume_plan_block.py`（同族夹具对齐）。

**遗留（明写未做）**：① **S8** `hub/task_pack.py` 清单读面的两源 fallback（`idx["it"] or plan["start_it"]`
把差一的两源塞进同一表达式）——独立可后置，本轮不动；② **旧脏包不自动处理**：`x24-stack5` 的 hub 侧假 it1
（`offline/0805a8f36a305708/it-001/`，fp=`551d7846…`、rowless，与账本里 `it=1 opt_bytes=0` 那一行）
**必须人工清理或重跑该轮**，否则真 it1 重传会撞 409 conflict —— 这正是新闸的本意（让人看见并裁决，
而不是静默丢）。
—— 全文（现场证据 / 根因 A–D / S1–S9 / 验收门槛 / 评审修订表）→
`plan/offline-start-checkpoint-it-collision.plan.md` · 评审 → `plan/offline-start-checkpoint-it-collision.review-bf.md`

## §82 停腿课复活：ABORTED 不再是终身停车 + 复活卫生 + 拒收作废 + `/admin/cancel-job`（2026-10-11，plan/aborted-course-revival）

**触发**（x24-stack5 事故，2026-10-11）：一门课被调度器判停腿（ABORTED）后**三条复活通道
（`reopened_parked` / `reopenable_skipped` / `fresh`）在设计上都够不到它** ⇒ 不重启 serve 就是
终身停车。事故当日 11:15:33 停腿 → 16:05:59 因 node upgrade 重启才经 `fresh` 在 it56 续跑
（窗口 ≈4h50m）。⇒ **§68 第 3/4 条的两句陈述（「也没有出口」/「唯一解法是训练侧重启」）自本条起
不再成立**（旧条文按「只增不改」原样保留）——出口 = 人改课程文件 / 停课再开课 / 作废中毒的 job。

**根因（逐条在代码上核实）**：① `_settle_rounds` 只对 QUEUE_DONE 记 `done_hooked`，
而 `reopened_parked` 的准入门要求 `course in done` ⇒ ABORTED 永不入；② 调度器级 `_abort`
（`worker/loop_scheduler.py`，连败 5 次/门禁 ABORT 的落点）不写 `report.skipped_at`（唯一写者是
`loop_serve._record_skip`）⇒ `reopenable_skipped` 遍历不到；③ `fresh` 要求课不在 `runtimes`
（停腿课仍在）。另两处「拒收 ≠ 作废」：三重校验拒收只抛异常、**训练侧会话保留**（`ctx.remote`
不清）⇒ 重试只 probe 同一 jid、把同一份坏结果重落 5 次——毒 job 炸的是**领它的那门课**。

**落地（W1–W7，serve 侧零协议 / hub 侧纯加法）**：

* **W1/W2（`trainer/loop_serve.py`）**：ABORTED 进 `done_hooked`（「已处理 ≠ 已收官」——不写
  `run_complete`、不发云机 PAUSE）；serve 主循环在 `trace.action == "aborted"` 拍补
  `_record_skip(SKIP_KIND_STEP, …)`（与一步级 SystemExit 同闸）。
* **W3 复活卫生（评审 F1 的必修项）**：`_leg_abort` / `_remote_fail` / `_consec_fail` 是**引擎级
  终态**（`loop_remote_fail.py:111` 置位、全仓无复位点），而复活**复用热引擎**（C-0 前科）——
  不清的两种结局都不叫复活：同 it 复活 ⇒ 重落坏结果 + `_leg_abort` 立刻上抛 ⇒ 2.5 分钟后再停腿；
  it 已前进复活 ⇒ 成功收口一轮后撞陈旧 `_leg_abort` ⇒ `finish(ROUND_STOP)` ⇒ **一轮假收官**。
  新增 `_revive_hygiene(rt)`（两处复活共用）：清三旗 + `runner.contexts.pop(本课)`；
  **不动** `runner.finished`（真硬边界/预算的语义）。
* **W4 去重**：`reopened_parked` 复活成功后从 `skipped`/`skipped_at` 摘名——同一「停→开」不双复活。
* **W5 判据**：`SKIP_KIND_STEP` 指纹纳入**账本 mtime**（与 ENQUEUE 同款）——「人作废/重发 job」落的
  `job_cancelled`/`job_pending` 本身就是盘上事实变化 ⇒ 课自动复活（用户停课仍拦）。
* **W6 拒收终局**：`verify_and_land` 三处拒收改抛 `TripleCheckError`（`HubClientError` 子类，
  消息逐字不变）；`remote/hub_client.cancel_job`（净态门 + 幂等）在 `_remote_ppo_land` 拒收时落
  `job_cancelled`（含可读 reason）并原样上抛；`_remote_ppo_step` 对拒收**清 `ctx.remote`**
  （瞬时性落位失败**不清**——重试只重落，不白烧云上重算）。⇒ 下一次 attempt 重新发布/规划。
* **W7 人工把手**：`hub/store_ledger.cancel_job`（单 job 定向作废；判据 = `claimable_job_ids()` ∧
  ∉`_claimed|_computing`——与全池版**同源**，在飞不撤）+ `hub/queue_observe` 门面转发 +
  `POST /admin/cancel-job?job_id=…`（404 未知 / 409 在飞 / 200 + `{cancelled, inflight, why}`，
  幂等可重放）。全池版循环体抽成 `_cancel_job_locked` 复用，行为逐字不变。

**M0-a（前置读数，已答）**：hub 与训练侧**共读**同一份 job 账本——多课程 hub 每课 store 的
`jsonl_path = <traj>/<course>/training_log.jsonl`（`hub/queue_scope.py:108-110`），训练侧同址
（`trainer/loop_lifecycle.py:585`）⇒ 拒收作废走账本路线成立，不必走 HTTP。

**守卫**：`tests/trainer/test_serve_aborted_revival.py`（7 例：W1/W2 记账、两条复活通道、
**复活后连续两轮仍活**（W3 判别式）、同拍只复活一次（W4）、判据不变不复活、指纹含账本（W5）、
卫生纯函数）· `tests/remote/test_remote_ppo.py`（拒收作废 + 幂等）·
`tests/worker/test_remote_ppo_phases.py`（拒收清会话 / 瞬时不清）·
`tests/hub/test_admin_cancel_job.py`（三态 + 幂等 + 判据同源）· 既有契约
（`test_serve_skipped_retry.py:362`、`test_loop_scheduler.py:262`、`test_auto_handoff.py:1017/:1034`）原样绿。
门禁：`nn-python-gate.sh` 4202 passed / 10 skipped。

**后果**：停腿课在**改课程文件 / 停开一次课 / 作废毒 job** 后自动复活**并真正续跑**（不必重启
serve、不重建引擎）；毒 job 有账本终局与人工把手；复活判决态不再跨复活存活。**未做**：定时器式
自动重试（I-2：复活仍以「盘上事实变化」为闸）。

## §81 结果回传失败时备份那一份线上体：`<job_dir>/backup/`（2026-10-11，plan/rollout-topup-fastpath §3.6）

**触发**（用户第 1 条后半句）：结果是最贵的产物，而回传是它唯一的出口。`post_result` 已经重试 5 次
（指数退避，约 31s 退避 + 5×120s 超时），但重试**耗尽**之后那一份就只剩一行日志
（`★ 结果回传失败 job …`），`_result.json` 还在本地盘却没有任何出站通道。同一条链上还有两个更糟的形状：
① `_result.json` 只服务「**本节点重领同一 job**」的幂等重传（`_ensure_payload` 一清场就没了）；
② drain 超时（`★ 回传收尾超时`）时进程直接退出，在飞的那几份结果同样只在日志里存在。

**落地**：新增 `remote/job_fs.backup_failed_result(work_dir, jid, result, *, it, log)`，接在
`remote/job_round._on_settled`（即回传落定那一刻）的失败分支（`not out.ok`）——成功路径**一个字节都不多写**。

* **落的是线上体**：`pack_result_v2(result)` 的字节，与 POST 发出去的那份**逐字节相同** ⇒
  恢复 = 原样重发一个 POST（`Content-Type = WIRE_V2_CONTENT_TYPE`），不重跑 PPO、不需要翻译层。
  这也是它**不**落 `_result.json` 的原因：那份是 dict，要重发还得再过一遍编码器（而编码器版本与当轮
  hub 的兼容性正是失败现场里最不确定的一环）。
* **文件名带齐三样**：`it<N>-<jid>-<sha256:16>.result.v2` —— 不看内容就知道是谁的哪一轮、字节变没变。
  原子落盘（临时名 + `os.replace`）：半个文件不会被误当完整备份（`install_tree` 同款习惯）。
* **三条纪律**：① 绝不抛（写不成只 WARN）——它是最后一米的保险，不能反过来把收尾搞挂
  （回调还跑在**上传线程**里）；② 不改 job 状态（备份不是回传，hub 不知道它存在）；
  ③ 不进任何门禁（判据/DoD 都不看它）。
* **回收**：住在 `<job_dir>/` 里 ⇒ 随 job 目录被 `prune_job_dirs` 回收（keep-2 窗口），
  **不需要**新豁免（这也是它**不**住 job 目录隔壁的原因——参照搬回暂存根那份豁免的教训）。
* 守卫：`tests/remote/test_result_backup.py`（5 例；端到端那两条走**真** `run_one_round` + **真**
  `ResultUploader(mode="sync")` 注入必抛的上传函数，接线不是靠文本断言钉的）。

**已知边界（明写，都在这里，没有偷着丢）**：

1. 同一 job **被重领**时 `remote/download.py` 清场重建 job 目录 ⇒ 备份随之消失。它是一个**恢复窗口**
   （失败后到重领前，人/后续自动化把文件取走或重发），不是永久档案；要跨重领留存得另立位置 +
   自己的保留策略（且得防无限增长）。
2. `drain()` 超时那条路径（在飞结果永远不落定）**不写**备份——那一档已有响亮一行；
   要覆盖得让 uploader 记住 result 并给一个收尾钩子（本次未做）。
3. 云机（Kaggle / 离线）腿上备份留在节点盘上，而回传失败的那一份**没有**走 `deliver_zip` 回本机
   ⇒ 目前主要服务本机/可直接登机器的现场。要有用得上得先给它一条回传通道（待立项）。

## §80 aistudio 传输硬化：砍三笔纯税（预取自停 / 让路自停 / 持久缓存）+ 控制面连接池与短预算 + 批量 blob（2026-10-11，plan/aistudio-transfer-hardening）

**触发**（用户 2026-10-09 + 现场 log）：aistudio（`worker 身份 aistudio-c`，hub 走
`rochester-athletes-herbs-statutes.trycloudflare.com` quick tunnel）是三块云盘里网络最不稳的。
**换链路已否决**（named tunnel / tailscale / 国内中继一律不动）⇒ 本条的收益**只能来自传输层省税**，
链路固有特性（`p0_p95` 尾部、同会话速率 358→187→43 KB/s 单调衰减）按**已知不可改的环境参数**对待。
决策与被否决备选 → `DECISIONS.md` §2026-10-11-goalnn-aistudio-transfer-hardening。

**一句话**：病灶**不在字节量**（payload 早已 tar.xz 瘦身到 2.12MB），而在三笔**纯税** ——
① 预取白传 4.24MB / **0 命中**（它自己还排队 23.9s、让路 10 次）；② 让路税买不回控制面速度
（`p0_p95=30.3s` 而 `p0_p50=1.1s`）；③ 冷启动每会话白付 3.23MB（code 2.49 + init 0.38 + ref 0.36），
因为缓存根在 `/tmp`（`run_pull_worker` 的 `work_dir` 缺省 `/tmp/remote-worker`）。

### ★ 现场标签怎么读（这一处**读反过**，评审 P0 抓的）

`remote/http.py` 的 wire 标签是 `label = f"{wire_seg or path}/{bulk_prio}"`：

| 行 | 含义 |
|---|---|
| `payload/P1` | 本 job 的**关键下载** |
| `payload/P2` | **预取自己**（预取也走 `download_payload`：`wire_seg="payload"`、`bulk_prio=P2`） |

⇒ `bulk payload/P2: 排队 15.7s` 是**预取自己在等通道**，不是「关键 payload 被预取挤到 15.7s」；
方向也相反——`bulk_sched.py` 是 **P1 挤走 P2**（P1 在等时 P2 不许新开工）。**P2 是受害者，不是加害者。**
「关键下载排队 ≤2s」这条目标据此**撤下**（本次 log 里没有 P1 排队的证据）；预取的净成本记在
**带宽 + 它自己的排队**上（它仍值得关，但理由不是「挤了关键下载」）。

### 七件改动

| 档 | 病灶 | 处置 | 装配点 |
|---|---|---|---|
| **A1** | 预取白传 4.24MB / 0 命中 | 会话内**自适应自停**（**不动**全局默认 `PREFETCH_DEPTH_DEFAULT=3`） | `prefetch.py::prefetch_worth_it`（纯函数）· `job_round.py::_prefetch_fill` |
| **A2** | 让路税买不回控制面 | `p0_p95` 超阈值 ⇒ 会话级降到 never 语义 | `bulk_sched.py::yield_worth_it`（纯函数）· `worker.py::worker_loop` 每轮收尾 |
| **A3** | 缓存根在 `/tmp`，冷启动 3.23MB | 缓存根可配持久目录（缺省**逐字旧行为**）+ 容量上限 | `notebook_runtime.py::run_pull_worker` · `worker.py --cache-dir` · `download.py::prune_caches` |
| **B1** | opt/ref 两次 GET = 两次建连 + 两次慢启动 | 批量 blob 端点（一次 GET 分帧多件；旧 hub 逐个回退） | `hub/blob.py::_serve_blob_batch` · `download.py::parse_blob_batch` / `download_blobs` / `resolve_blobs_batch` · `train_core.py` |
| **B2** | 控制面每请求一次 TLS 握手（取消环 1.5s 一发） | 控制面专用连接池（**永不进 bulk**；**复刻代理判据**） | `remote/control_pool.py`（新叶子模块）· `http.py::_request` |
| **B3** | 控制面干等 15–30s | 预算收到 6s + 失败**不退避、立刻换连接**重抽一次 | `job_lifecycle.py::CONTROL_TIMEOUT_SEC` · `http.py::_request` |
| **E1** | 「准备 95.2s」分不清在传还是在算 | 拆三个计时：解包 / 物料落地 / blob 解析 | `worker.py::run_job` 准备段 |

### A1 预取自适应自停（判据是纯函数）

**判据**（`prefetch_worth_it`，三条同时成立才停）：`prefetched ≥ 2` 且
`white_bytes ≥ 3MiB` 且 `taken/prefetched < 1/3`。证据不足一律「继续」（返回 `True` = 继续）。
停 ⇒ `_prefetch_fill` **在 peek 之前** `return`，**连 peek 都不发**（peek 本身也抢控制面；
现场 `11:00:00 prefetch: peek 失败（TimeoutError）` 就是证据），并打一行**可观测的**原因：
`预取自停：白传 4.24MB / 命中 0/2（门槛 <1:3 且白传≥3MB）——机制保留，--prefetch-depth 可重开`。

**两处口径改动（评审 P0，原文案按原定义**永不触发**）**：

1. **白传 = 「已下载但从未被 `take()` 的字节」+ 被 P1 挤走的半截**（`PrefetchStore.white_bytes()`）。
   原案写「挤走 + 入库未命中丢弃」，现场只有 ≈0.25MB ≪ 3MB 门槛 ⇒ 判据是**死的**。
   白传的 4.24MB 全在「下过网但从没被吃」这一笔上。
2. **最小样本 2 + 预热豁免**：`job_round` 每次 claim 都 `take()`，而预取的是**下一份** ⇒
   **会话第一个 job 的命中率按构造 = 0**（轮到它之前不可能被 `take()`）。只用命中率会把完全
   健康的预取在前两轮关掉。⚠ 别拿 `misses` 当分母（「claim 到的 job ≠ 预取候选」是**正常**事件）。

`preempt_wasted` 必须在 `_wire_flush` **之前**登记（`wire.py` 的 flush 会 `pop` 整只桶）
⇒ `_flush_prefetch_round(store, log)` 先读 `_wire_totals(PREFETCH_WIRE_ID)` 再 flush。

### A2 让路档位按 p0 自适应

常量与判据住 **`bulk_sched.py`**（判据是**调度器**的，`wire.py` 只是账本）：
`YIELD_GIVEUP_P95_MS=10_000` + `YIELD_GIVEUP_MIN_SAMPLES=20`（**必须有**：分位数是小样本噪声
敏感量，会话早期 1–2 个坏样本就能把 p95 拉到 30s，据此关让路 = 拿噪声当证据；分位为 0 = 还没测到，
也一律「继续让」）。`worker_loop` 每轮收尾读一次 `stats()`，不划算 ⇒ 一次性
`configure_yield(after_sec=inf, total_budget_sec=0)` + 一行
`让路自适应关闭：p0_p95=30.4s ≫ p50=1.1s（控制面尾部不是被 bulk 挤的）——让路只拖长传输`。
**会话内不回升**（分位数只增不清）。`--bulk-yield never` 起步 ⇒ `_yield_live=False`，根本不进这个复查。
装配是**进程单例**上的全局动作 ⇒ 退出必须还原（`finally` 里
`configure_yield(after_sec=_prev_yield[0], total_budget_sec=_prev_yield[1])`，既有还原链未动）。

### A3 持久缓存根

`cfg["cache_dir"]` 为空 ⇒ **逐字旧行为**（子进程 argv 一字不改）；给了才 `--cache-dir`，
`worker_loop(cache_dir=…)` 把三棵**内容寻址缓存**（`code_cache` / `ts_code_cache` / `blob_cache`）
挂过去，**job 工作目录仍走 `work_dir`**（`/tmp`，每轮清场重建的语义不变）。

**容量上限是 A3 的前置，不是可选项**：这三棵树按 sha 存且原本**完全没有预算**（预取有 64MB，它们没有）。
`download.py::CODE_CACHE_MAX_BYTES = 256MB`，**三棵合计**（每棵各 256MB = 把上限悄悄放成 768MB）、
按 mtime 丢最旧、`*.tmp`（写入中的半成品）**永不 prune**、删除走 `rmtree_best_effort`
（沙箱删除保护拦得住 `shutil.rmtree`）。

**两个附带修掉的洞（评审 P2）**：

- **命中必须 touch mtime**：`_cache_blob` / `_ensure_code` / `_ensure_ts_code` 原先命中就 `return`，
  不 touch ⇒ prune 按 mtime 丢的**不是最久没用**，而是最早写进来的（「谁先来谁先死」，会把天天命中的
  code 删掉）。
- **坏件覆盖修复**：键是 sha、内容却不是它的那份坏缓存，原先「存在就跳过」⇒ 每轮
  「命中 → 校验不过 → 重下 → 又不写」，白付一辈子下载税。现在用刚校验过的字节**覆盖**。

**aistudio 的持久目录由用户在笔记本 cell 里给**（plan 不指定路径：`/home/aistudio` 只是
`tailscale_boot.py` 的**搜索根**之一，找不到也不报错 ⇒ 「它存在且可写」的证据不成立）。

### B1 批量 blob（一次 GET 拿 opt+ref）

**落点在 `train_core.py`**：opt/ref 的解析都在训练核里（不在 `download.py`），所以「合成一次 GET」
必须把 **ref 的开关提前判**——`kickstart_kl` 的阈值判断是**纯 manifest 读**（不依赖任何计算），
上提安全；判据抽成 `kick_kl_value()` 与 `blob_wanted()` 两个纯函数（可直接钉行为，不必读源码找字符串），
判据原文与措辞逐字照搬。`_wanted = {opt: opt_sha}`（+ `ref: ref_sha` **仅在 kick 开时**）
⇒ 一次 `resolve_blobs_batch`；`_resolved()` 是「先查本轮批量结果，查不到逐字退回 `_resolve_blob`」
（退回而不是重写，才不会把安全阀分叉成两份——那是静默 warm-start 的入口）。

**帧格式刻意不用 base64**（+33% 膨胀会吃掉省下的字节）：`name\n<len>\n` + raw 重复。

- hub 侧认 `?name=a,b,c`（**单名逐字走旧分支**）；**任一环节不可得就整笔 404** —— 半份会让调用方
  把「部分成功」读成「全拿到」⇒ 静默 warm-start 那一类事故的形状。
- worker 侧解析**任一环节不对就 `ValueError` ⇒ 整批逐个回退 `download_blob` 单取**；这条回退链
  就是「旧 hub 兼容」本身（旧 hub 收到逗号名会走 `blob_path` 的未知名 400）。
- **缺件就少一个键，绝不编造**；preloaded 字节不符 / 网络字节不符 sha ⇒ `RetryableError`。

★ **稳态收益要诚实**：opt 首次下载后会自查进 `blob_cache`、ref 的 sha 恒定（BC 冻结 master）
⇒ 稳态两件都走缓存命中，能省的只有**冷启动那一次**建连（≈1–2s）。**不是**「每轮省 2 次往返」。

### B2/B3 控制面：连接池 + 短预算

- **池只服务控制面**（`control_path(path)`），且**只在非回环**时走（回环 = 本机 hub 走
  `net_http.urlopen` 绕代理，不能改）；bulk 仍每次新建连接（「换连接 = 重抽一次签」的能力必须留着）。
  实现 = `remote/control_pool.py`（**零仓内依赖的叶子**，DAG 层 0）：stdlib `http.client.HTTP(S)Connection`
  懒建 + 「异常即丢弃重建」。**为什么单独成模块**：`tests/remote/test_http_split.py` 有一条护栏 ——
  `http.py` 顶层可变容器**只能有 `_POLL_WARN_AT`**，连接池就是个进程级 dict，塞进去会当场踩那条护栏。
- ★ **代理判据必须复刻 `_get_opener`**：自造的 `http.client` 连接若不挂代理，非回环的控制请求在
  Colab userspace 这类「`urlopen()` 不读 `HTTP_PROXY`」的环境里会直接连不通。
  `control_pool._proxy_for` 与 `http._get_opener` 用**同一套 env 名**（`{scheme}_proxy` /
  `{scheme.upper()}_PROXY`，有单测钉住不许分叉），HTTPS 走 `set_tunnel`（SNI 用目标主机）。
  （已知残留：平台**全局**代理设置——Windows 注册表——只有 urllib 侧认，池侧只认 env 名。）
- **超时预算** `CONTROL_TIMEOUT_SEC = 6.0`（`peek` / `priority` / `status` / `release` / `fail` /
  `heartbeat` / 取消环），失败**不退避、立刻换连接重试一次**（`CONTROL_ATTEMPTS=2`，重试发生在
  `http._request` 的**传输层**）。⚠ **心跳是 POST**（不是「幂等 GET」），但语义上幂等（续租只是把 TTL
  推后）；安全性：心跳周期 60s、租约 300s ⇒ 连续 2 次 6s 失败仍剩 4 次机会。
- 与 `priority 问询失败 —— 按无人在做处理` 这条降级语义无冲突：重试后仍失败才降级，且**日志写明重试次数**
  （旧文案只写「失败」，会把「6s×2」读成「一次没接上」，进而误判要不要去和别人抢同一份活）。
- **重抽只在传输层一遍**：`job_lifecycle` 层不许再套一层循环（两层相乘 = 4 次 × 6s，预算与
  「把 30s 切成可见失败」的账一起失效）——有单测钉住。

### 判据（预注册，真机取数用）

| # | 判据 | 回退档 |
|---|---|---|
| 1 | 单会话出现 `预取自停：…` 一行，且此后 **0 条** `prefetch …` 日志（含 peek 失败行）；预取这行的 `wait=` 不再出现 | `--prefetch-depth 0` |
| 2 | 同会话 `yield=` 从 10 降到 **0**，而 `p0_p95` **不劣化**（劣化 >2× ⇒ 回退，说明让路确实在干事） | `--bulk-yield always` |
| 3 | 第二次会话起 `code=cache-hit`、`blob:ref=cache-hit`；`cache_dir` 占用 ≤ `CODE_CACHE_MAX_BYTES`；出现 `cache prune: …` 才说明预算在起作用 | 不给 `cache_dir` |
| 4 | 冷启动那一次的 blob 段合并为一次（`blob:opt+ref`）；**下行字节数不变**（省的是建连） | 旧 hub 自动回退单取 |
| 5 | 控制面失败行的延迟 ≤6s（现状最长干等 30s），且日志写明「已重试 2 次」 | 恢复 15s / `REMOTE_CONTROL_POOL=0` |

`p0_p95` 的门槛刻意写成「让路关掉后**不劣化**」而不是「降到 6s」：链路本身是瓶颈时，
传输层只省税、治不了病；剩余可用的手段只有 B1/B2/B3（**减少往返次数**，让尾部少暴露几次）。

### 验证面（本机可跑的）

新增/改动 7 个测试文件 **107 用例全绿**（`tests/remote/`）：`test_prefetch_adaptive.py`(9) ·
`test_yield_adaptive.py`(7) · `test_control_pool.py`(14) · `test_blob_batch.py`(16) ·
`test_cache_persist.py`(9) · `test_train_core_split.py`(+3：批量优先 / 缺件退回安全阀 / kick 门在批量之前) ·
`test_notebook_runtime.py`(+2：缺省 argv **没有** `--cache-dir` / 给了才有且 `--out` 不变)。

★ 本轮落进实现的一处真 bug（门禁抓的，不是 review）：`train_core.py` 的 ref 分支在把 `ref_sha`
上提进 `blob_wanted` 之后**仍引用那个名字** ⇒ 一开 kick 就 `NameError`。修法是从**同一份装批结果**
取回（`ref_sha = _wanted.get(BLOB_REF, "")`），不重读 manifest（两份读法 = 未来会分叉）。
门禁（`bash tools/githook/nn-python-gate.sh` = ruff + mypy + `pytest tests/ e2e/`）**全绿**。

### 未做 / 未取（不写成已做）

① **§判据五条的真机读数未取**（aistudio 重拉一个会话、跑 ≥3 个 job 才行）——代码与单测已齐，
本机无该环境（见 `docs/nn.progress.md` §3.1 的未决行）。② **Range 续传**不做（本次唯一浪费是
preempt 的 0.25MB，救不回来；门槛未变）。③ **更高压 payload** 不做（preset 3→6 已量：体积只
−2.6~−3.0%、打包 +6.2s，换 0.08s 传输 = 净亏）。④ **第二 bulk 通道 / 分块并行下载**不做（违反
「同一时刻仅 1 条 bulk」硬不变量；若要动，先单变量实测确认不会重现「两侧同时沉默」再谈）。
⑤ ~~**C1 `code.zip` 按角色裁剪** 未做（要先量一次冷启动里真正被 `import` 的模块占包体多少）。~~
**已做（2026-10-13）→ §88**：量法取「从云端入口做 import 闭包」，实测 2.796 MB → 1.221 MB。

---

## §79 集群代码快照：`code.zip` 的打包时机从「每课首次 publish」上移到「会话启动」（2026-10-10，plan/cluster-code-snapshot）

**用户报障**：「每一门课程，开课时实时打包 code.zip，不对！应该是 trainer/hub 启动时打包一份
code.zip，只要不重启，所有训练的课程都用它。用以避免本机代码修改中开新课，worker 取到不同的代码。」

**问题：打包点是四个，且都是 per-course**：

- `trainer/loop_remote_job.py:252-259`（PPO）：`hasattr(self, "_code_sha256")` 只做**进程内**去重；
  `code_zip_path = Path(job_root)/"code.zip"`，而 job_root 来自 `<traj>/remote-jobs` = **每课程一份**。
- `trainer/bc_loop.py:346-347`（BC）：**每轮**重打（连进程内去重都没有），同一个 per-course job_root。
- `hub/queue_observe.py::shared_code_zip`（`GET /code`，colab bootstrap）：遍历各课 job_root 取
  「第一份真存在的」⇒ 拿到哪门课的代码**取决于 `--discover` 的发现顺序**。
- `trainer/loop_export.py::_ensure_ts_code`（`ts_code.zip` 同族；**P1 同日已并入会话快照**，见下「TS 运行时」段）。

⇒ 会话内改本机代码后开新课：共享的 worker 池交替领到**两份代码**的 job（shard 行宽 /
METRICS_VERSION / 奖励语义都可能不同）。文档其实早写着这个意图（`remote/hub_client.py:510`
的 docstring「hub 启动时一次打包」、`hub/smoke_loopback.py:195`、「改了 `remote/` 必须重启 loop」），
只是锚点选在了「课」而不是「会话」。

**修法（已实施）**：

- 新增 `remote/code_snapshot.py`：快照落 `<repo>/tmp/.code-snapshot/`，**内容寻址**
  （`code.<sha12>.zip` + `snapshot.json`；元数据最后原子替换）。内容寻址是**必做**而非美化：
  消费者把 `(zip_path, sha256)` 缓存在进程里，固定名 `code.zip` 会在「锚死亡、下一个启动者重打」时
  让活着的消费者**读到新字节、手里却是旧 sha** ⇒ 云端 `ensure_code` 逐候选按 manifest 的 sha 选件
  必对不上（报错还会指向「传输损坏」）。
- **启动路径 `ensure`**（锚活着 ⇒ 复用；死了 / 指纹不符 / 元数据坏 ⇒ 重打）：`hub/boot.py`（`anchor=hub`）·
  `trainer/run_rl_cluster.py::main`（`--serve`：进程内多课程，就是本会话的锚）· `trainer/run_rl.py`
  （`export` / `run_rl`，**含控制台「切离线」起的导出进程**）。抢锚用 `O_CREAT|O_EXCL` 锁 + 有界等待
  （≤10s，超时自打：启动绝不挂住）。
- **消费路径只 `read`、永不换代**：PPO/BC publish 走 `published_code_zip()`（缺快照 ⇒ 回落
  per-course 打包 + WARN，**绝不**悄悄成为新锚）；`shared_code_zip()` 首选快照（`course=` 参数保留但
  不再影响结果），缺失/坏 ⇒ 回落旧扫描。半死集群（hub 死、trainer 活）里开新课也不会悄悄换代码。
- **锚存活两个口径**：读面（含每轮 BC publish、每个 `/code`）只看 **pid 存活**（`proc_cmdline` 在
  Win11 24H2 起要起子进程——热路不付这个钱）；`ensure` 的分岔口再加**命令行指纹**（pid 复用必须重打；
  误重打在固定时间戳打包器下同 sha ⇒ 代价≈0）。命令行读不到 ⇒ fail-closed（重打）。
- **不做**源码新鲜度检测 / TTL（用户口径：开发中的代码不能重打包，**重启才生效**）。代价是硬性的：
  改了 `nn-training/*.py` 而不重启 ⇒ 云端继续跑旧代码、本地无任何异常；只能用启动日志里的 `sha12`
  事后对账。

**TS 运行时同族（P1，2026-10-10 同日落地）**：`ts_code.zip`（节点跑 rollout 的 TS 运行时，
`worker/iter_rollout.py` 靠它）原来也是 per-course——`trainer/loop_export.py::_ensure_ts_code` 落
`<job_root>/ts_code.zip` + 进程内缓存，同一个 hub 上两门课的 rollout 因此可能跑在**两份 TS** 上（与
`code.zip` 完全同构的缺陷）。现在与 `code.zip` 共用同一份会话快照：

- **一次打包产出两件**：`code.<sha12>.zip` + `ts_code.<sha12>.zip`（元数据加 `ts_zip` / `ts_sha256` /
  `ts_bytes`）。两族**各有自己的保留窗口**——`_prune` 按族算（混在一起按 mtime 排会把刚打的
  `code.zip` 挤掉，ts 件更新时更容易发生）。
- 消费侧 `published_ts_code_zip()` 与 `published_code_zip()` 逐字同规（快照优先 / 缺失回落 per-course
  打包 + 响亮 WARN / **绝不建锚**）；`_ensure_ts_code` 改调它——延迟 import 面从 `remote.hub_client`
  上移到 `remote.code_snapshot`（`test_loop_export_split.py::DELAYED_IMPORTS` 同步换锚）。
- **两件独立降级**：ts 打包失败（例如 checkout 里没有 `src/`）只 WARN + 该字段留空 ⇒ 消费侧回落。
  hub/trainer 启动不接受「一个可选件打不出来就不起」。
- **ts 的 sha 核验放在消费点**（`published_ts_code_zip`），不在读面：读面每次调用已经要哈希 1.4MB 的
  `code.zip`，再叠 ~2.5MB 的 ts 就是给「两件都不看的调用方」白付；而它每进程只被调一次
  （`_ensure_ts_code` 有实例缓存）。核验失败（截断/手改）⇒ WARN + 回落——不把对不上 sha 的字节送去
  云端（那会在云机侧报「传输损坏」，错指向本地实测不符）。

**控制台侧（P2，同日）**：组件卡在**建快照的那个进程行**上贴一枚 `code <sha12>` 徽章——回答
「本次集群会话跑的是哪份代码」（打包时机已上移到会话启动 ⇒ 它在会话期间是常量）。链路 =
`bundles/snapshot.ts::readClusterSnapshot()`（只读元数据）→ `stateView.codeSnapshot` →
`panels/ComponentCards.tsx::codeSnapshotBadge()`（锚种类 → 行：`hub`→hubServer；
`trainer`/`export`/`run_rl`→trainingLoop；**认不出 ⇒ 不贴**，不猜）。悬停给全量（zip 名 / 完整 sha256 /
打包时刻 / 锚 pid 与存活）；锚已亡时文字不变、悬停点名。`codeSnapshotDir()` 认
`BCITY_CODE_SNAPSHOT_DIR`（**与 python 侧同名同义**）⇒ 两侧可一起重定向到夹具，控制台读的那份与
trainer 建的那份不会各读一处。

**逃生开关（plan §8.3，同日）**：`rl-config.json` 的 `rl.no_cluster_snapshot`（与 `slim` / `cf_*` 同规；
**不进课程文件**——改课程文件会动 `course_fp` 触发 D14 熔断）或 env `BCITY_NO_CODE_SNAPSHOT`。打开后
**所有消费点**一起回落 per-course（= 改动前的行为）：判据只住**读侧一处**（`read_cluster_snapshot()`
开头 `→ None`），启动路径**不分岔**（`ensure` 仍照常建一份，一次 ≈4s，但没有任何读者 ⇒ 语义就是禁用）
——这样开关不可能「只关掉三条启动路径里的两条」。控制台的包过期判据随之回落 mtime 口径（保守方向）。

**配套：控制台「包是否过期」的代码维度换锚（同一变更，不可拆）**：§63 立的判据是「源文件 mtime 不早于
包 mtime」，在冻结语义下会把「改源码但不重启」**误**判成过期——作废 + 重导出来的**还是同一份代码**：
白烧一次分钟级导出，并让云机多等一段 404 等包窗口（导出失败支还会因为 `restorePackIfMissing` 用
`renameSync` 挪回归档、**mtime 保留**而反复触发）。新判据 = 「包内 `code.zip` 的 sha vs 当前集群快照 sha」：

- 控制台新增 `bundles/snapshot.ts::readClusterSnapshot()`（只读元数据；`anchorAlive` 用 `pidAlive`）。
- 包内 sha **不给 dashboard 加 zip 依赖**（它至今零运行时依赖）：python 导出时旁挂
  `<包>.meta.json`（`remote/bundle.py::bundle_meta_path`；跨语言常量 `bundles/marks.ts`，用例读 python 源对账）；
  作废/恢复包时 sidecar 跟着走。
- 快照不可知（没快照 / 锚已死 / 老包没 sidecar）⇒ **回落** `newestCodeMtimeMs` 口径（保守方向：
  宁可白重导一次，也不放旧代码去云端）。
- ⚠ §63 正文与本仓 `DECISIONS §2026-10-04-goalnn-pack-freshness-on-handoff` 里写的
  `actions/course-mode.ts` 规则表 **⑥/⑥'** 是**历史编号**（该文件 M4 已删）；活实现是
  `actions/auto-offline-handoff.ts::autoBundleDecision` 的 **④/④'**。按「旧条目只增不改」，本条目反指，
  不就地改旧正文。

**回归**：`tests/remote/test_code_snapshot.py`（20 例：幂等复用 / 锚死重打 / 损坏自愈 / `read` 不打包不删 /
内容寻址不失配 / 同源码重打同 sha / pid 复用指纹 / 命令行读不到 fail-closed / 陈锁接管 / 抢锁不挂启动 /
保留份数 / publish 快照优先 / 无快照回落且不建锚 · **P1**：两件同拍产出 / ts 打包失败只降级 / ts 快照优先 /
ts 无快照回落 / 坏 ts 件被消费点拦下 / 两族保留窗口互不挤 · **逃生开关**：打开后 code+ts 两条腿都回落且
不建锚 / 两个入口（env 与 `rl.*` 键）的判据逐条）· `tests/trainer/test_loop_export_split.py`
（`_ensure_ts_code` 的注入点上移到 `remote.code_snapshot` + 真跑回落支且不建锚）·
`tests/hub/test_shared_code_snapshot.py`（4 例：快照优先且
`course=` 不再影响结果 / 回落旧扫描 / 坏快照回落 / 全无 ⇒ None + 404 措辞）·
`tests/helpers/remote_dag.py` 账本登记（`remote.code_snapshot: 2`）+ `tests/hub/test_hub_queue_split.py::ALLOWED_IMPORTS`
+ `tests/trainer/test_loop_remote_split.py::DELAYED_IMPORTS`（三处「新边先红再登记」）·
dashboard `tests/auto-offline-handoff.test.ts`（换锚两例 + 两套口径纯判据 + 旁挂件跨语言对账 + 快照读取边界）·
`tests/web-component-snapshot-badge.test.ts`（锚 → 行：hub→hubServer / trainer·export·run_rl→trainingLoop /
认不出不贴 / 悬停全量 + 锚已亡点名 / SSR 落行位置）+ `tests/server-api-state-view.test.ts` 的快照投影
（`BCITY_CODE_SNAPSHOT_DIR` 夹具 ⇒ sha12·锚·存活；坏 JSON ⇒ null）。

**未决（下一步）**：无。P0 / P1 / P2 与 §8.3 的逃生开关均已落地（2026-10-10）。

**门槛（2026-10-10 实测）**：`bash tools/githook/nn-py-safe.sh -m pytest -q tests/remote tests/hub tests/test_remote_dag.py
+ tests/test_layering.py tests/trainer/test_loop_remote_split.py` ⇒ **1446 pass / 0 fail**（先 `ruff check .` + `mypy .` 全绿）；
`bun run check` ⇒ **2479 pass / 3 skip**；`bun run build` 过。**caveat（环境）**：本机**有在跑的训练集群**，
`tmp/<课>/` 被训练进程持续写 ⇒ dashboard 全量套件（`cd dashboard && bun run test`，1528 例）会偶发 1–2 例
读实时课程态的 flake（`server-api-course-ctx` / `server-api-course-override` / `server-api-snapshot-cache`），
**同一文件单跑即绿**（本轮也拿到过一次全量全绿）；nn 侧同因：`tests/remote/test_offline_deliver_proc.py::
test_restart_does_not_replay_consumed_commands` 满载红、单跑绿（沙箱/文件占用，非回归）。
落地记录见 DECISIONS `§2026-10-10-goalnn-cluster-code-snapshot`。

## §78 采样节点自动注册：hub 成为 `rl-config.json` 的第二写者（2026-10-10，plan/rollout-node-auto-register v2）

**触因**：采样节点（云机 rollout / eval）原来靠**人工**把日志里的 ★URL + ★authKey 抄进本机
`nn-training/rl-config.json` 的 `nodes[]`。两处疼：① 抄错/忘抄 = 节点不干活（而队列模式看着像「没节点」）；
② **quick tunnel 每次重连换域名** ⇒ 没同步就是整天 HTTP 530（旧 cell 注释已写明，仍是手工同步）。
用户指令：让云机自己把 `{id,url,authKey}` 注册进训练机。

### 改名

`mv nn-training/ipynb/rollout.cloudflared.ipynb nn-training/ipynb/rollout.ipynb`（`mv` 不是 `git mv`）。
**必改的活引用**：`worker/iter_rollout.py`（拒单文本 2 处）· `remote/tailscale_boot.py`（注释）·
`tests/remote/test_tailscale_boot_bun.py`（守卫常量 + 注释）· 本节与 §49「唯一口径」表的采样节点行。
**历史正文不就地改名**（`docs/nn/runtime-opt.md:340/1078` · 本节之前的 §49 老正文 · `DECISIONS.md` 的
老条目 · `plan/online-offline-role-routing.plan.md`）：与 §2026-10-01-goalnn-log-keeps-era-names 同精神 ——
旧名指向「写下当时那个文件」，就地改名会把当时坐标读成今天坐标。

### 协议（hub 侧，Bearer = `HUB_TOKEN`，与其余 admin 端点同鉴权）

| 端点 | 语义 |
|---|---|
| `POST /admin/nodes/register` | `{id,url,authKey,concurrency?,label?,skipPing?}` → upsert `nodes[]` 该 id；响应 `{ok,id,action}`（`created\|updated\|unchanged`） |
| `POST /admin/nodes/unregister` | `{id}` → `enabled=false` + `unregistered_at=<ISO>`，**不删**（下个会话原地复用） |
| `GET /admin/nodes` | managed 条目清单（id/url/label/enabled/concurrency/unregistered_at；**不回 authKey**） |

判定顺序即契约：鉴权 → body 形状与字段域（id `[A-Za-z0-9._-]{1,40}`，与控制台 `validWorkerId` 同域；
url 必须带 scheme；`authKey` 非空；`concurrency` 可选 1..1024；`label` 可选 1..64）→ **本机表节点保护**
（命中非 managed 条目 ⇒ 409，云机不许覆盖手工登记的 `mac`/`a97`）→ **ping 门**
（`distribution.node_ping` 不通 ⇒ 422 **不写盘**；`skipPing=true` 可绕，日志响亮）→ 落盘（读整份 rl-config、
**只改 `nodes[]`**、`common.fs.atomic_write_json` 原子替换、无变化不写盘；文件不存在 ⇒ 409 不凭空造）。

### F1：`enabled` 归控制台（状态机必须闭合）

评审 pre-check 抓到的洞：若 `register` 只声明「保留 enabled」，而 `unregister` 置 `enabled=false`，则
**第二个会话起节点永久 disabled**（新会话的 `agent.auth` 必是新 key ⇒ 必走保留腿）—— 崩溃退出反而正常，
DoD 只测了「置 false」那半。定案三条路径：

| 上一轮结束方式 | 条目状态 | 再注册时 |
|---|---|---|
| 干净收工（`unregister`） | `enabled=false` + `unregistered_at` | **恢复** `enabled=true`，清掉标记 |
| 崩溃/被杀（无标记） | 原样（`enabled=true`） | 照旧可用 |
| 会话进行中控制台停用（无标记） | `enabled=false` | **原样保留**（云机不顶运维的决定） |

⇒ **永久停用 = 删条目**（或去掉 `managed`）：这是有意保留的残余语义，写进 DECISIONS 条目。

### F2：缺省 `concurrency` **不写键**

派发读 `n.get("concurrency") or ping.cpus`（`trainer/dispatch.py:343`、`eval_dispatch.py:859`、
`queue_local.py:425`）。旧 cell 的载荷语义本来就是「0/不填 = 不额外限流」，而注册 body 若填 1 会把 96 核云机
**静默限成单槽**。故：只有 `workers > 0` 才带 `concurrency`；既有条目的 `concurrency` **永不改**（控制台手工值）。

### 实现落点

* `hub/admin.py`：三个路由 + 模块级**纯函数** `_read_rl_config` / `_merge_managed_node`；
  ⚠ 只 import `common.distribution` / `common.fs`（F3：`worker.config_file` 也是 L0，同层上向边会红在
  `tests/test_remote_dag.py`——而它不在本 plan 的 pytest 子集里，别踩）；`ADMIN_METHODS` 已补三个方法名。
* `remote/rollout_node.py`（新，L1）：通道决策 `resolve_link` · 地址 `registry_url`（转调
  `tailscale_boot.resolve_hub_url`，不再抄第二份「逐字一致」）· 载荷 `build_register_payload` · 去重
  `should_register` · 错误分类 `classify_error`（auth 立即放弃 / net·server 30→60→…→300s）· `register` /
  `unregister`（注入 `urlopen`）· `run(cfg, log, secret)` 主流程。三条顺序硬纪律：**凭据先于 `ensure()`**
  （代理注入后平台 Secrets 取不到，2026-09-17 事故同族）· **公网下载包 `platform_net_env()`**（bun 在
  ensure 之前装、cloudflared 在 `_public_net()` 里装，先例 `battle.offline.ipynb:408-409`）·
  **422 ⇒ 回落到 cloudflared 并重注册**（tailscale userspace 的入站不可达是已知限制）。
* `ipynb/rollout.ipynb`：薄 cell（CFG / `_secret` / 保活 / clone / `run()` 调用 + 日志 tee 到文件）；
  bun / cloudflared / 通道 / 注册全搬进模块 —— 与 `battle.tailscale.ipynb` 同构。

### 证据 / 门禁

`tests/hub/test_node_register.py`（28 例：F1 三路径 · 字段域与 `validWorkerId` 对拍 · 本机表节点 409 ·
ping 门 422 与 `skipPing` · unchanged 不写盘 · 原子写后 JSON 合法且只动 `nodes[]` · unregister 语义 ·
GET 脱敏）· `tests/remote/test_rollout_node.py`（纯函数 + register 三态）·
`tests/remote/test_rollout_node_notebook.py`（cell 可编译 · CFG 覆盖模块读的每个键 · 凭据先于 `ensure` ·
下载包 `platform_net_env`）· `tests/test_remote_dag.py`（层号 `remote.rollout_node: 1`）· 各 hub 拆分守卫。

### 不做 / 残余

* **不做** `last_seen`：无合法落点（admin 禁模块级可变状态、`_HubQueue.STATE_WRITERS` 是精确集合、
  写进条目 = 60s 一写）；排障看 hub 日志 + 条目自带的 `unregistered_at`。
* **不做** TTL/过期剔除：每轮热读 + ping 门 + 派发失败 `nodeFailStreak` 兜底已够；无可用节点时回落纯本机。
* 控制台的并发输入仍是 1–64（`actions/nodes.ts`），云机可自报 1–1024：超 64 的值控制台手工改动会被拒，
  属既有边界（hub 侧不改写 `concurrency`）。
* **威胁模型**：`HUB_TOKEN` 持有者（= 全部云 worker）能 register / unregister 任意 managed id / 用
  `skipPing` 绕 ping 门 —— 与「job 提交」同级信任，接受；两侧都打响亮日志。
* **真机冒烟未跑**（Colab tailscale 入站 / 换名重注册 / 会话终止恢复）：要真云机，见 plan §4 DoD。

—— 决策（含被否决备选）→ `DECISIONS.md` §2026-10-10-goalnn-rollout-node-auto-register；
实施细节与 DoD → `plan/rollout-node-auto-register.plan.md`；评审（F1–F13 逐条事实链）→
`plan/rollout-node-auto-register.review-bf.md`。

## §77 「重启不重放已消费的 final」：判据要与**可判定**的证据对齐（2026-10-10，修满载 flake）

**触发**：`bun run pygate` 满载时慢层红 —— `tests/remote/test_offline_deliver_proc.py::test_restart_does_not_replay_consumed_commands`
断言 `result POST 出现 2 次`（14 次全量里红 2 次 ≈ 1/6；单跑 / 空载必绿）。这是 §74 那条用例的
**第二种显形**（§74 是 `_append` 自锁**挂死**，这次是**重放**；同一条用例、同一个窗口）。

**量出来的机制**（只读探针 `tmp/flake_probe.py`，挂在并发的全量上）——记录父侧每次「重启时判段末
摘要送没送」的两个证据源各自怎么说：子进程**状态面快照**（每 tick 写一次，`DRAIN_TICK_SEC = 0.5`
再加一趟 sync）与 `delivered.json` **账本**（子进程拿到 200 后**当即** `_save_ledger()`）。
抓到的那次失败：

```
append_final it_end=3 restarts=0 written=0     # 段末摘要入队
_decide ret=False snap=False ledger=False      # ← 两边都说「没送」
append_final it_end=3 restarts=1 written=88    # 按设计重述一次（hub 侧覆盖写）
```

即：**hub 已经把 POST 收下了，而子进程还没把「已送」落盘**（窗口 = 一趟真网络 + 一次原子写）。
在那窗口里杀子进程 ⇒ **任何**磁盘证据都只会说「没送」⇒ 父侧按设计重述。同一条窗口对逐轮产物
同样成立（hub 收了产物 POST、子进程还没记账 ⇒ 重启后那一轮会再传一次）。

**结论：是判据错了，不是代码错了。** 跨进程崩溃下「恰好一次」**不可判定** —— 「已送到」与
「可能送到」在事后看来同形。本设计选的是 **at-least-once**：重述一次（覆盖写幂等）比丢一份段末
摘要便宜（§10.3 把「未送达」列为要响亮记录的事故）。所以改的是**用例的判据与杀点**：

  * **慢层（真子进程）**：杀点同步到**安静点** —— 账本记全 3 轮 + 摘要已送（**磁盘证据**，不是
    hub 那边的计数），此后断言「result POST 恰好 1 次」「控制文件里 `final` 只有一行」
    「已投过的轮各恰好一次」；重启后再摆上第 4 轮，断言**新积压照推**（respawn 不是罢工）。
    确定性，且仍然钉住 C15（offset 归零重放会让前两条同时红）。
  * **快层（假子进程）**：窗口那条路（`result_done` 钉成 False ⇒ **必须**重述）由 §74 的
    `test_restart_restating_the_final_does_not_self_lock` 确定性覆盖（它同时管有界返回）。

**顺手修的一处证据优先级**（窗口变窄，不改语义）：`_result_done_from_disk()` 原先**先看状态面快照**，
而快照是**每 tick 的快照**、账本是**写完即落盘**的那份 ⇒ 在「hub 已收到 POST、快照还没刷新」这一段里
会判 False：白重述一次 ~1.9MB 的段末摘要，`close()` 还会虚报「段末摘要未送达」。现在**账本优先、
快照兜底**（两边都没有 = 按没送处理 ⇒ 宁可重述）。

**测试/证据**：新用例
`tests/remote/test_offline_deliver_async.py::test_result_done_prefers_the_ledger_over_a_stale_status_snapshot`
（先红后绿：快照钉成陈旧、账本钉成已送）；慢层用例改杀点后**单文件 12 连跑 0 红**。

两两并发的全量 A/B（同一台机器、同配置、同一时段；各 3 波 × 2 并发，`--forkdist 8`，
即 16 worker 抢 16 核 —— 比门禁本身更满载）：

| 批次 | 配置 | 目标用例 |
|---|---|---|
| 改动前（`/home/hj/battle-base`，纯净 HEAD） | 6 次全量（两两并发） | **3/6 红**（全是同一条断言：`result POST 出现 2 次`） |
| 改动后（本树） | 6 次全量（两两并发） | **0/6 红** |

> 同一批 A/B 里那 3 次红是**同一条断言**（不是别的用例被带倒）：纯净树那条用例的杀点落在
> 「hub 已收下 POST、子进程还没落盘」的窗口里 ⇒ 重启重述一次 ⇒ `assert 2 == 1`。
> 这条窗口对**逐轮产物**同样存在（重启后那一轮会重传一次），所以老判据里的
> 「产物 POST 恰好 3 次」也悬在同一个窗口上；新判据的杀点在安静点，两条同时定下来。

—— 决策 → `DECISIONS.md` §2026-10-10-goalnn-deliverproc-final-flake

## §76 kind=iter 的 rollout 并发：`workers: 0` = 节点自定；课程侧 `workers` 成死键（plan/course-workers-removal，2026-10-09）

**触发**（用户 2026-10-09）：「课程里的 `workers: 8` 不合理——课程并不知道它将会在哪个环境做
rollout。不管是 LAN 集群还是自主 worker（tpu 机有 96 cpu 核心可用），该设置项都未能有效校准
rollout 进程数。」

**病灶（机械解释）**：`curricula/*.jsonc` **167/167** 门课都写着 `workers`（164 个 `8`、3 个 `2`，
复制粘贴常量，无实验语义）。远端 kind=iter 那条腿 `trainer/loop_remote_drive.py` / `loop_export.py`
取 `remote_iter_workers or args.workers` ⇒ 训练机的**本机配额**（8）被当成**节点并发**发下去；
节点侧 `worker/iter_rollout.py` 的夹取只降不升（`min(requested, …, cap)`，`cap = cpu_worker_slots()`）
⇒ 96 核机器上 `min(8, 94) = 8`。

**决定（两部分）**：

1. **课程侧**：`workers` 是**机器级**键（`docs/nn/rl-config.md` §1.1 A 类），读面删除（不再覆盖
   `args.workers`、不再记 restart-only、生成模板不再发）。**字段与存量 167 个文件里的键永久保留**
   （课程文件字节 = `course_fp` 语料血缘；`extra="forbid"` 下删字段 = 全部拒启），死键由**开课侧**
   一行告警点名（`biz.course_spec.dead_key_warnings()`；不放 `apply_course`——只读视图
   `course_openable` 走同一条链，会被控制台每拍轮询重复打）。
2. **wire**：`manifest.rollout.workers` 新增一档 **显式 `0` = 节点自定（auto）**（缺席仍 = 1，
   老字节语义不变；负值仍拒收）。节点按 `cpu_worker_slots()` 定档（96 核 ⇒ 94，与离线段
   `with_rollout_workers` 同口径），日志出「**并发定档**」行；env `NN_ROLLOUT_WORKERS_MAX`
   正整数仍是上限，「0 = 不夹」**不再**把自定档抬成 `MAX_WORKERS`。发布侧不再回退 `args.workers`，
   `--remote-iter-workers` 只剩操作员加压阀语义（0 = 自定，>0 = 钉住）。

**为什么不能照抄离线段**：离线段的 spec 是**节点自己**拼的（`remote/plan_run.py` 的 `iter_spec` +
`with_rollout_workers`）——它当然知道自己几核；kind=iter 的 spec 由训练/导出机拼、hub 归一化后
下发，训练机**不可能**知道节点核数 ⇒ 只能让节点在 wire 上收到「自定」。

**为什么 `0=auto` 不引入版本 skew**：kind=iter 的节点跑的是**随 job 落地的 hub 侧代码**
（`remote/worker.py` 的 `_ACTIVE_CODE_SHA` 热替换护栏：版本不符 ⇒ `CodeChangedError` 自重启），
两侧永远同一 commit 解释 `workers`。

**测试/证据**：`tests/remote/test_remote_iter.py`（发布侧 0 保留 · 节点自定取核数口径 ·
env 正整数压上限 · env=0 不塌成 256 · 训练侧不发 `args.workers`）· `tests/common/test_manifest_split.py`
（0 接受 / 负值拒收 / 缺席仍 = 1）· `tests/biz/test_hot_reload.py`（死键读面与告警）·
`tests/biz/test_course_spec_split.py`（模块面闭集登记）。
门禁：`bash tools/githook/nn-python-gate.sh`（ruff + mypy + tests/ + e2e/）绿。
—— 全文（评审 R1–R9 处置、逐文件落点）→ `plan/course-workers-removal.plan.md`

## §75 worker 预取状态上报：`POST /admin/worker-prefetch`（纯观测，不参与调度）（plan/dashboard-ppo-live-rows，2026-10-09）

**触发**（用户 2026-10-08）：首页 PPO 区只有一行历史份额（`PPO 合计 N job · <名> <份额>`），
回答不了「这几台机器**此刻**正在算哪一轮、下一轮下好了没」。

**三段的数据来源**（每段都据实，缺就不画）：

| 段 | 事实面 | 谁提供 |
|---|---|---|
| 计算中 | hub 活租约 ∧ `computing_ago` 非空（已 `POST /jobs/{id}/start`） | `queue_state().courses[].inflight[]`（+`course`/`it`） |
| 下载中 | 认领未开算（`computing_ago == null`）∪ worker 上报的预取下载中 | 同上 + worker 上报（按 job_id 去重） |
| 已下载 | 软持有里已下好的候选（`held()`）—— hub 完全看不到 | worker 上报 |

**为什么单开一条端点**（而不塞进 `/jobs/peek`）：peek 的「不认领 / 无副作用 / 不动游标」是有测试
钉住的契约（`tests/hub/test_priority_schedule.py`），写旁路表会把它弄脏；而这条上报**零副作用**、
失败即丢（与 `prefetch.py` 的「预取失败不是失败」同口径：不进 `ProtocolError` / `report_job_failure`）。

**形状**：`{"worker": "<env>-<link>", "held": [jid…], "dl": [jid…]}`；**worker 只报 jid**，
`course` / `it` 由 hub 解析（`course_of` + `_manifest_summary`）——权威 manifest 在 hub，
worker 那份 `meta.json.summary` 只是 peek 时的快照（一处解析、一处口径）。
读面在 `GET /admin/queue` 的 `worker_prefetch`（TTL `WORKER_PREFETCH_TTL_SEC = 60s` 过滤；
全空报告不出现；解析不出的 jid 保留条目但 `course=""` / `it=null`——**不编**轮次）。

**两个「不许」**：① 上报**不进任何派发判据**（写面只碰 `_worker_prefetch` 那张 TTL 表，与
`_offline_disks` 同规）；② **失败不重试**——hub 的 `_auth_ok` 按来源 IP 记无效鉴权（满 5 次封 3600s），
一条观测腿不该有能力把配错 token 的盘自己封掉。

**节拍与退避**：worker 每轮预取末（`PREFETCH_ROUND_SEC = 5s`）比对**规范化**快照，
形状没变就**不发** HTTP（常态 0 命中/0 下载 ⇒ 一个进程生命周期只发首轮那一笔——首轮必发是因为
hub 的表是进程内存：worker 不重报就会让面板永久少一行）；失败后**静默 12 轮**
（`PREFETCH_REPORT_BACKOFF_ROUNDS`）再试——实测一条连不通的观测腿每轮各付一次连接超时会
把预取本身拖慢（≈1.6s/轮，四轮就吃掉一次现场）。

**自主盘**同样出行：持 `hold.state == 'live'` 的盘领整段任务包（在 PPO 归属账本里根本不出现），
轮次取 `/admin/offline.progress` 的**已补传产物口径**（跨 run 取最大，落后真实进度 ≤1 轮）。

**验收**：`tests/hub/test_worker_prefetch.py`（11 例：读数形状/TTL/身份/空报告清空/未知 jid/端点
400-413-200/纯观测+peek 无副作用回归）· `tests/remote/test_soft_hold_prefetch.py`（新增 5 例：
`begin/end/snapshot` 窗口、形状未变不发、失败后不留悬挂、退避、上报腿 best-effort）·
`dashboard/tests/ppo-worker-live.test.ts`（13 例）。

**指针**：决策 `DECISIONS.md` §2026-10-09-goalnn-ppo-live-rows；计划与规格 →
`plan/dashboard-ppo-live-rows.plan.md`。

## §74 补传腿 `_append` 自锁死：重启的「重述段末摘要」重入不可重入锁（2026-10-09）

**触发**：`bun run pygate` 满载时慢层红 ——
`tests/remote/test_offline_deliver_proc.py::test_restart_does_not_replay_consumed_commands` 60s 超时，
转储栈停在 `remote/deliver_proc.py::DelivererProcess._append` 的 `with self._lock:`；单跑 / 空载全绿。

**根因**：`_append` 持 `self._lock` 调 `_ensure_alive()`；按需重启那条路里，子进程已死 +
`_final_obj` 有值 + `_result_done_from_disk()` 还是 False ⇒ 锁内**再调一次** `_append()` 重述段末摘要
（★C1/C15 的设计行为）—— 而锁是 `threading.Lock()`（**不可重入**）⇒ **同一线程自锁死**，
`submit_round()` 永不返回（生产形态 = 训练线程永挂，比它要救的「腿半死」更难查）。触发窗口 =
kill 子进程时 hub 已收到 POST、而子进程还没把 `result_done` 落盘；满载时子进程记账一慢，窗口就开
（这正是本类 `close(timeout)` 与 `_ensure_alive` 存在的场景 —— 旧装里的「脏」后半段）。

**修法**：`self._lock = threading.RLock()`（跨线程互斥语义不变 —— 全模块只有 `_append` 用这把锁；
同一线程重入是设计需要的），原地注释写明原因。回归用例（快层、无子进程、无网络）
`tests/remote/test_offline_deliver_async.py::test_restart_restating_the_final_does_not_self_lock`：
kill 假子进程 + 钉 `_result_done_from_disk()=False`，另起线程调 `submit_round`，主线程**有界**等它
返回（自锁死是「不返回」不是「抛错」；没返回就不收线 —— `close` 也要拿那把锁），先红后绿。

**验收**：`bun run pygate` 三连绿（3943 passed / 9 skipped，34s / 33s / 41s）；快层 + 慢层两文件
19 例绿；`bun run check` 绿。

**后续（同日）**：这条判据已扩成静态守卫并在**全仓**每条持锁路径上审过一遍（含此前两个盲区：
方法内/闭包锁、hub store 跨文件混入）—— 见 `docs/nn/engineering.md` §70 与
`tests/test_lock_reentrancy.py`。

## §73 claim 的进度锚以**响应时刻**为准：控制台核对是阻塞调用，不得计入 hold 龄（2026-10-08）

**触发**：`bun run pygate` 三条 e2e 红 —— `e2e/test_hold_e2e.py::test_full_hold_cycle_recovery_then_takeover_then_revoke`
· `e2e/test_auto_handoff_e2e.py::test_full_cycle_hold_takeover_revoked_and_reclaim`
· `e2e/test_auto_handoff_e2e.py::test_dead_holder_does_not_block_seizing_another_course`。
症状是同一个：claim 明明回 200，紧接着 `GET /offline/hold` 却是 `state=stale` / `held=false`
（`reason=held-stale: w-a（进度静默 2s…）`）、清单 `claimable` 翻 true、同一台盘的 busy 闸
同时失效（一拖一形同虚设）。

**根因（单变量，实测）**：claim 的第一个进度锚在 `claim_offline` 开头就打（`note_hold`），
而 claim 成功后、响应前的控制台新鲜度核对（`hub/offline.py::_ask_console_freshness` →
`trigger_auto_handoff`）是**阻塞**调用：控制台不可达时本机实测 **~2.1s**（上限
`TASK_PACK_TRIGGER_TIMEOUT_SEC=8s`）⇒ 租约送到客户端手里时，锚已比判活窗（e2e 的
`BCITY_HOLD_PROGRESS_STALE_SEC=2`）还老。「刚建、还没打点的 hold 不该被当场判死」这条写死的
语义于是在最需要它的秒级窗 e2e 上破功；生产 900s 窗不显形（2s ≪ 900s），但语义上**任何**
超过判活窗的核对延迟都会重演。

**修复（一处）**：`hub/offline.py::_post_offline_lease` 在 `_ask_console_freshness` 之后、
`self._json(payload, 200)` 之前，用 `note_progress(course, token=lease.token)` 重打锚 ——
语义 = 第一个进度锚以「客户端拿到租约」为准；内存即新（闸镜像同拍），落盘走既有 60s 节流；
带令牌门 ⇒ 核对期间万一被别人 stale-接管，这一拍不会把旧主复活。

**被否决的备选**：① 把 e2e 判活窗 2s 调大 —— 治的是测试，而「响应时刻 = 客户端拿到租约」才是
对的语义，且窗大了，秒级判活就不再被测；② 在 `hold_state` 里给新 hold 加宽限 —— 把「锚打早了」
藏进判据，下一个阻塞副作用还会再演；③ 把控制台核对挪到 claim **之前** —— 领不到的 claim
（busy/foreign）也会去敲控制台，且「作废在本次响应返回前完成」不再紧贴取包那一刻。

**验收**：`tests/hub/test_auto_handoff.py::test_claim_hold_anchor_is_stamped_when_the_lease_reaches_the_client`
（假钟 + 控制台核对耗 5s > 2s 窗；旧码上红 `assert 'stale' == 'live'`）·上述 3 条 e2e 转绿 ·
`bun run pygate` 全绿（3887 passed）。

## §72 派发模型重构：课程无模式 · 接管（hold）唯一真源 · BC 独占（plan/worker-type-dispatch-model，2026-10-08）

**一句话**：把「在线/离线」从**课程的一等概念**降成**worker 的类型**——课程不再区分在线/离线
（更没有 auto），派发只看两件事：**这门课有没有被接管（hold）** 与 **这份活归谁（job 自己的 role）**；
「还活着吗」只认**进度信号**（心跳不算）。本节是全文（判据 / 状态表 / 真值表 / 上界语义 / 代价 /
兼容矩阵 / 落地与门禁）。

**交付序**（每步独立绿、独立提交）：

| 刀 | 内容 | 提交 |
|---|---|---|
| M1a | 判据 + `offline-dispatch.json` v2 双写（`hold` / `pending_export`） | 2026-10-07 |
| M1b | 消费点切换（派发闸 / 清单 / claim / 取包门 / true 观测面） | `d8a5a0e2` + `427d8e21` |
| M1c | 删「已无消费者」的旧符号（`parked` / `_sync_parked`） | 2026-10-07 |
| M2 | 训练侧 `held` 通道（去 rl-config 模式；双通道读 hub + 文件） | `701846cb` |
| M3 | 自主腿：轮内打点 + 点名腿先 claim + 409 三态分流 | `cfd9a4b7` |
| M4 | 控制台去模式（删意图表 / 三颗钮 / 权威徽标；`overview.holds`） | `beee107f` |
| M4b | hub 侧旧符号删除（`_modes`/`mode_of`/`authority_of`/`AUTO_*`） | `013bac5b` |
| M5 | BC 独占（双角色 kind / 无备份 / 进度租约 / drain 互斥 / 自主腿 BC） | 本笔 |

### 69.1 术语与不变量

| 术语 | 定义 | 旧口径 |
|---|---|---|
| **自主 worker** | 跑 `battle.offline.ipynb`（`remote/offline_boot.py`）：按课领整段，云端自主跑 rollout+PPO | 旧「离线盘」（role=offline） |
| **协作 worker** | 跑 `battle.cloudflared/tailscale.ipynb`（`remote/worker.py`）：只领 PPO / BC 作业 | 旧「在线盘」 |
| **接管（hold）** | 自主 worker **claim 成功且任务包在盘**后的**课程级独占**；只认一个持有者 | 旧「离线租约 + 翻 mode」 |
| **进度信号** | `/offline/progress`（轮内打点）· `/offline/artifact` · `/offline/result` · BC `/jobs/{id}/epoch` | 新增（**心跳不算**） |
| **掉线** | 接管后 **900s 无任何进度信号** ⇒ 判掉线（惰性判据，谁读谁算） | 旧 180s 心跳静默 + 900s TTL |
| **pending_export** | 「有人正在给这门课导包」的**软态**：不建 hold、不压派发、不停本机、不撤单 | 旧 `begin_auto_handoff` 的翻 mode 半边 |
| **drain** | 自主盘**正在跑一份还在推进的 BC 作业**（Q5） | 无 |

六条不变量（违反即 bug）：

1. **课程无模式**：hub 无 `_modes`/pin/authority；console 无意图表/回灌；trainer 的等待不再读
   `rollout_src=run`/`run_iters`。**唯一 opt-out = 停课**（开课标记不在）。
2. **接管只在「包到手」后建立**（Q1）：claim 时包不在盘 ⇒ **不建 hold**，回 409 `pending_export`。
3. **接管的解除**：`release`（段末交还）/ 进度掉线（900s，惰性）/ 人工 `revoke`。
   `takeover=1` **不得覆盖 live hold**（覆盖 live 必须先 revoke）。
4. **活性只认进度信号**；心跳（60s 独立线程）只续 TTL。
5. **掉线 = 惰性判据**：派发闸 / `/offline/tasks` 读面 / 本机 held 派生**三处同源**（同一把尺子）。
6. **压下只在进度新鲜时**：hold live ⇒ 该课对所有协作面不可派 + 本机停跑；stale ⇒ 自动恢复
   （新盘可直接 stale 接管，不必 `takeover=1`）。

### 69.2 状态表（课程视角）

| 状态 | 进入 | hub 派发 | 本机 trainer | 备注 |
|---|---|---|---|---|
| 在训·无接管 | 开课（**无模式参数**） | 正常派 PPO 给协作盘 | 跑 rollout + 发布 | — |
| 导包中（pending_export，**软态**） | claim 遇缺包（Q1） | **照常派**（不占任何闸） | **照常跑** | 只服务：①别的盘知道「有人在导包」（排序靠后，不是闸）②`offline_stalled` 的 `pending-export` 锚点 |
| 接管中 | claim 成功 ∧ 包在盘 | 该课**压下不派**（含 §68 备份副本腿） | held 等待（轮边界生效） | 导包完成前到不了这一档 |
| 接管掉线 | 进度静默 ≥900s（惰性） | **自动恢复**派发（在队任务照常可领） | 自动恢复（`GET /offline/hold` + 文件双通道） | §69.4 |
| 正常交还 | 段末跑满 / release | 恢复 | 恢复 | 摘要链不变 |
| 停课 | 删开课标记 | 不可领（唯一 opt-out） | 既有停课语义 | **在跑 hold 不杀** |
| 强制解除 | 人工 revoke | 同掉线 | 同掉线 | 控制台钮（`release_hold=1`） |

### 69.3 判据：四象限真值表（P2-1「三钟收敛成一条」）

**「任何合法接触（心跳 ∨ 进度）都刷 TTL；只有进度刷 `last_progress_at`」**。心跳死 ≠ 掉线，
心跳活 ≠ 活着——两者组合出四象限（`lease_verdict` 的顺序仍是 expired → revoked → mine → stale → foreign）：

| 心跳 | 进度 | 判读 | 依据 |
|---|---|---|---|
| 活 | 新 | **live** | 正常在跑 |
| 活 | 老 | **stale** | §68 的假活教训：进程活着但没有任何推进 |
| 死 | 新 | 判 live（防御） | 进度本身刷 TTL ⇒ 这格理论上不可达 |
| 死 | 老 | **expired** | 掉线（子集：stale） |

判活窗唯一来源 `hub/task_pack.py::hold_progress_stale_sec()`（900s，env `BCITY_HOLD_PROGRESS_STALE_SEC`）；
`store_leases.HOLD_STALE_SEC` 是**抄本**（那个模块不许 import 调度上层），由
`test_store_gate_windows_match_task_pack_constants` 把两份钉住。★M4b 删掉了旧的
`OFFLINE_LEASE_STALE_SEC(180s)` 与 `lease_verdict` 的 `beat_at` 退回腿——**一条租约没有进度字段
即不可证明活着**（保守方向：允许新主接管）。

**轮内打点**（Q2 硬要求）：`remote/offline_boot.py::install_progress_pinger` 挂在
`common/progress_hook` 上，事件源两层——`worker/iter_rollout` 每结算一局（轮内）+
`remote/plan_run` 的段开工/每轮开工/落盘上传前/重试（轮边界，`force=True` 顶开节流）。
节流 `PROGRESS_MIN_INTERVAL_SEC=240`（M ≤ 300s，且 `3M ≤ 900s`）；**绝不另起线程**（那是心跳的教训）。
回归用例（评审 §6-1 的修订版）：**单轮 wall_sec >900s ∧ 轮内每 ≤300s 有完成事件 ⇒ live**；
**整轮零完成事件 >900s ⇒ 判掉线**。

**M0 前置读数（本机无法给出，如实记）**：plan §3-M0 要求从既有回传的 `iters[].wall_sec` 统计各课
单轮 P50/P95，并定下「P95 > 600s ⇒ 重开 Q2 阈值裁决」。本机（开发仓）**没有任何真机离线回传语料**
（`offline/` 产物只出现在 pytest 临时目录）⇒ P50/P95 **未测**，Q2 的重开条件**既未触发也未证伪**。
⇒ 待办：真机下一份离线段回传落盘后补记 P50/P95 到本节（若 P95 > 600s，按 plan 重开 Q2，**不许默默改常量**）。

### 69.4 清单 / 领取 / 取包：三面同源

- **`?worker=` 上界语义（P2-x/F14）**：`/offline/tasks` 的 `claimable` 是**上界**——不带 `?worker=` 时
  **不含**「一拖一（D3）」这一层；带 `?worker=` 才是**同参可领**（清单说 `claimable=true` ⇒ 同参
  `claim_offline` 必成功，守门用例 2）。并发窗口（别人抢先领走）不在契约里，守卫只在无并发下跑。
- **claim 三态**（Q4 / P0-4）：`POST /offline/claim` 必须带 `?proto=2`，缺它 ⇒ 409 且响应体带
  `busy:true` + `error` 全文 + `proto_required:2`（旧 notebook 会把这行原样打进会话日志 ⇒
  「请刷新 `battle.offline.ipynb`」能到达现场，且它走 blocker 路径**不会双跑**）。
- **拒因分流**：`not_offline`（停课）/ `busy`（本盘在别处忙，**按 worker**）/ `foreign`（别人 live hold）/
  `held`（含 takeover 覆盖 live 的尝试）/ `pending_export`（无包；软态）——云机侧一律「本拍不跑，换下一门」。
- **取包门（P1-2）**：`GET /offline/task-pack` =「**无 live hold ∨ 持 lease 且 token 相符**」；
  live hold 时非持有者 409。点名腿（`CFG.course`）**统一先 claim 再取包**（M3）——不 claim 时，
  **自己上一段留下的 live hold 会把包锁住**；且「谁在跑这门课」在 hub 只认 hold 一个真源。
  `/offline/resume*`（只读锚点）**不加**此门。
- **`active_courses` 抖动（P2-7，有意）**：`/admin/queue.active_courses` = 「非 live-hold 且**有活**的课程数」
  ⇒ 一门课进 hold 会让它 0↔1 抖一次；**它是观测口径，不是判据**（判据在 `role_blocked`）。

### 69.5 BC 独占（★M5 / Q5 / 需求 7）

BC 是**双角色 kind**：`common/manifest.py::BOTH_ROLE_KINDS = {bc}`（`KIND_ROLES` 不动——bc 缺省仍归在线盘，
双角色是叠加在归属之上的**豁免**）。四条语义：

1. **只豁免角色闸**（`store_leases.role_blocked` 的 ①）；②归属 ③课程 hold 闸**照样吃它**
   （分支顺序 = 语义，`test_role_gate_lives_in_the_lease_critical_section` 连位置一起钉）。
2. **领取后独占、不发备份副本**：`_claim_locked` 对 `mode=backup` 的 bc 当面拒（`no_backup`）；
   `peek_jobs` 不把在飞 bc 摆成备份候选；push 腿的备份过滤**连试都不试**（判据源在 store）。
3. **进度租约**：`_last_progress` ← `POST /jobs/{id}/epoch`（**唯一写入点** `note_job_progress`）。
   `_lease_state` 的 bc 分支只认进度（心跳续 TTL 但不作活性）；**900s 无 epoch ⇒ 孤儿 ⇒ 让出**
   （与过期同路回收：stale 记录 + 毒包计数 + 账本 `lease-orphan-reaped`）。窗 = `BC_PROGRESS_STALE_SEC`
   （env `BCITY_BC_PROGRESS_STALE_SEC`），与 hold 的 900s **巧合同值、语义不同**（禁合并常量）。
   **有界代价（写死）**：租约被回收后原 holder 仍可能在跑 ⇒ 最坏这份 BC 被别人重跑一遍；
   它自己的回传仍被首写锁定挡掉（`_backup_authorized` 之外的重复回传不吃 403 的那条腿已由
   `store_result` 的首写锁定兜住）。
4. **drain 互斥**（一台盘同一时刻至多占一样——hold 或一个 BC 作业）：
   · 带课程 hold 的盘领不到 BC：`queue_claims._drain_blocked`（**跨课程腿**，只有 hub 层有全视图）
     接在 `claim_next` / `peek_jobs` / `claim_job` 三个拉活面上；同一门课那一半已被 ③ 吃掉。
   · 在跑 BC 的盘领不到课程：`queue_offline._busy_locked` 的 BC 腿（D3 的 busy 门再加一条）。
   · 实现细节：hub 层的 `role_blocked` 与 store **逐字同签名**（门面契约守）
     ⇒ drain 腿是它的兄弟 `_drain_blocked`，**没有**改那个函数的签名。
5. **自主腿**（`remote/offline_boot.py::try_take_bc_job`）：空档（清单里全是别人的 hold / 队列空）里
   顺路领一份 BC 跑掉——代理 = 包内 `worker_loop(once=True, role="offline")`，执行链与协作盘
   **逐字同一条**（`run_one_round` 单 job 生命周期）。前置闸 = 「本盘无 live hold」（`holds["mine"]`，
   与 Q3 同一份清单事实）；`holding=True` 连试都不试。领 BC 是**阻塞**的 ⇒ 跑完/让出才回课程轮询。
   失败一律消化成一行日志（这段腿绝不带走会话）。

### 69.6 兼容矩阵（F10 收窄后）

| 组合 | 结论 |
|---|---|
| 旧云机 × 新 hub | **不支持**：claim 缺 `?proto=2` ⇒ 409（`busy` + error 全文送达旧日志，且**不双跑**）。升级窗口 = 刷新 notebook |
| 新云机 × 旧 hub | 读不到 hold ⇒ 按现状降级照跑（与现状同级），UI 显示未知 |
| 旧 console × 新 hub | 模式 POST 400 退役文案（响亮）；启动参数 `--course a=offline` 保留解析 + WARN + 忽略（`/admin/courses` 行给 `mode_ignored`） |
| 新 console × 旧 hub | 读不到 hold ⇒ `held` 按空集写；UI 显示未知 |
| 旧 python × 新 console | `loop-control.json` 的 `held` 条目**宽容读**（`version`/`applied` 形状不变）；同机时钟前提（`tmp/` 共享） |
| 刷 notebook **但**用旧包 | 新引导 + 旧 `code.zip` ⇒ 打点层仍生效（打点住引导侧，F3 定案）；`proto=2` 由引导代填 |

### 69.7 一次性清理与门禁（M6）

- **数据面清理核对（本机实测，2026-10-08）**：`nn-training/rl-config.json` 的 `courses` 为空
  （无 `run_iters` / `rollout_src=run` 可删）；`tmp/console-state.json` **不存在**（无 `courseModes` 键）；
  `tmp/loop-control.json` 只剩 `{version, held}`（已是新形状）⇒ **三项清理无残留**。
- **e2e（`e2e/test_hold_e2e.py`，2026-10-08 追加）**：真 hub 子进程 + 真 HTTP + **秒级窗**
  （`BCITY_HOLD_PROGRESS_STALE_SEC` / `BCITY_BC_PROGRESS_STALE_SEC`）——“15 分钟无进度 ⇒ 掉线 ⇒
  自动恢复”在本层是真的跑出来的：① 全循环（claim 建 hold → 协作被压 → 超窗掉线 ⇒ 协作恢复 →
  轮内进度事件刷回 live → 新盘 stale 接管 → `release_hold=1`）；② BC 独占链（`holding:<课>` /
  双角色领 BC / `no_backup` / 在跑 BC ⇒ `busy` / 超窗让出 + 账本 `lease-orphan-reaped` /
  课程自动恢复）。A/B：关掉 drain 与 busy 的 BC 腿 ⇒ ② 当场红。
- **门禁**：`bash tools/githook/nn-python-gate.sh`（ruff + mypy + pytest `tests/ e2e/`）**3812 passed / 9 skipped**；
  `bun run check` 与控制台两条腿见提交信息（本刀未动 TS）。

## §71 离线「一拖一」闸两次自锁：窗口锚换 episode 起点 + 只算池内的课 + `--export-bundle` 启动期拒导（2026-10-07）

**触发**：用户报「离线 worker 领不到 `x21-psh-k10`，设成离线/在线都没有用」（Kaggle 自主 worker
20:05 起连续 `不可领/不可抢：x21-psh-k10[ready；authority=pinned_offline；busy: x21-psh-k5
正在交接（导包中）]`）。

**读数（先看现场，不猜）**：k10 自己是 `ready` + 有包（`task-x21-psh-k10.zip` 4.8MB，20:01:27）+ 无主，
唯一拒因是**别的课**占着闸。而 `tmp/x21-psh-k5/offline-dispatch.json` =
`claimed_offline:true / claimed_by:d1aad0a78d7b-00d6397d / claimed_at:19:59:20 / flipped_at:19:48:31`，
`task-x21-psh-k5.zip` **不存在**（`stale-packs/` 只有 17:37、18:51 两份作废包）。

**根因一：逃生门被重试者自己推着走**。云机等不到包会一直重试（`offline_boot` 15s 一拍）：
`hub/offline.py:513` → `begin_auto_handoff` → `queue_offline.py:866` **重写 `claimed_at = now`**。
而 `_busy_locked` 的第二条腿正是拿 `claimed_at` 当锚 ⇒ **重试者就是被卡住的那台机器** ⇒
「超窗 900s = 交接失败 ⇒ 不再占闸」（该函数旧注释的承诺，写在 `:979-980`）永久失效：hub 日志
19:48:31 / 19:48:56 / … / 19:59:20 连续 claim k5，每一次都把全池锁再续 900s。

**根因二（独立）：过期课永远出不了包**。k5 已跑到 it151 ≥ `iters=150`，而 `--export-bundle` 的
导出分支只住在 `step_course_iter`（`trainer/loop_round_steps.py:264-271`）——它是**轮内**的一步，
轮体在 `it > iters` 时一次都不进 ⇒ 进程**一条「全离线导出」都不打**，直接 `ALL DONE` + 收官
drain（`loop_lifecycle.py:369-380`）。现场代价：19:07 那次导出只换来一场按 it5..it150 逐检查点
400 局的 eval（~63 分钟，20:10 才到 it140），任务包永远不出现 ⇒ 根因一的「重试」永远没有尽头。
**两条根因叠起来才是「永锁」**：单有其一都会自愈。

**为什么用户三种动作都没用**（三条都是判据位置问题，不是操作问题）：

| 动作 | 为什么无效 |
|---|---|
| 切 **k10** 离线/在线（19:48–19:54 六次，hub 全 200） | 闸读的是**别的课**（k5），与 k10 自己的 `authority` 无关 |
| 切 **k5 在线/交还自动**（19:47:01） | 确实清了四键，但 90s 后云机 seize k5 ⇒ `begin_auto_handoff` 立刻重装（19:48:31） |
| **停课 k5**（19:59:26） | `stopCourse` 推 `mode=offline` 走 `pin=None`，`set_mode_pinned` 只有 `pin is not None` 那条腿清 `claimed_offline`（`:789-791`）；而 `_busy_locked` 只豁免 `pinned_online`、**不豁免 `stopped`** ⇒ 停课照占闸（重启 hub 也没用：记录在盘上） |

**落地（三处，全是换判据、不加机制）**：

1. `queue_offline.py::_busy_locked` 交接窗口锚 = **`flipped_at`**（`claimed_at` 只作缺键兜底）。
   `flipped_at` 只在首翻时写、重复 claim 不刷新、`set_mode_pinned` 切在线才清 ⇒ 一次交接最多
   占闸 `AUTO_HANDOFF_PENDING_SEC`。两个锚点时间轴仍**刻意分叉**：`stall_verdict` 的
   `pending-export` 照旧锚 `flipped_at`（活跃重试不触发停滞告警，也不该把死盘算作忙）。
2. 两条腿都改成「只算**在离线池里**的课」（`is_runnable_offline`；原写法只豁免 `pinned_online`）。
   停课（`stopped`）与冷课 online 记录（`not_offline`）不可能再有合法交接，而它们的残留**最清不掉**
   （见上表第三行）⇒ 停课课不再把全池锁满一个窗口。
3. `trainer/loop_lifecycle.py::export_refusal`（纯函数，`run()` 在 `self._setup()` 之后调用）：
   `--export-bundle` 且 `start_it > iters` ⇒ 响亮 `SystemExit`（裸 `[run_rl]` 行 ⇒ 控制台
   `exit-watchdog.tailFailureReason` 会把它当退出原因显示），文案给三条出路（调大 `iters` /
   改在线 / 走「导出权重」）。`iters <= 0` 走与轮内 `_export_offline_bundle` 同口径的文案。

**取舍（被否决的备选）**：

- **保留 `claimed_at` 锚 + 加 episode 硬上限 `AUTO_HANDOFF_MAX_SEC`**：硬上限必然 ≤ 现场用例里的
  2000s ⇒ 同一结果却多一个常量 + 一条判据（`plan/dispatch.review-hy.md` 已警告过常量别增生）；
- **只在导包触发账本 `give_up`（3 次）时才释放闸**：现场只烧到 2 次（节流 600s）且随后 k5 被停课
  ⇒ **修不掉现场**；
- **改控制台 `stopCourse` 带 `pin=0`**：治的是已被第 2 条治好的症状（离线按钮本来就命中 `:789`
  那条清键腿），多一条 TS 写面不值。

**验收**：现网那台锁 → `flipped_at + 900s` 自然打开（本次 = 2026-10-07 20:14:20）；此后
**停课 / 离线 / 交还自动**任一动作立刻开闸。用例：`test_busy_gate_window_anchors_the_handoff_start_not_retries`
（现场原型，旧码上红 `assert 409 == 200`）· `test_busy_gate_ignores_stopped_course_residue`
（旧码上红 `assert False is True`）· `test_handoff_window_anchor_is_flipped_at`（取代 R2-d 那条）·
`test_export_refusal_rejects_a_course_that_already_reached_iters`。
DECISIONS → `DECISIONS.md §2026-10-07-offline-busy-gate-anchor`。

## §70 自主 worker 收工即停：清单全终态 ⇒ 短窗口收工 + 保活线程收工即停（plan/offline-worker-graceful-exit，2026-10-07）

**触发**：Kaggle 自主 worker 现场（2026-10-07 17:02–17:49，`x21-psh-b0` + `x21-psh-b`）：两门课
17:03 就跑完，17:04 hub 已明说 `x21-psh-b0[completed…]` + `跳过 x21-psh-b：本会话已跑过这份包`，
却**空转到 17:33**（29 分钟）才收工；收工后 `[keepalive] alive (110/270 min)` 一直报到 17:49。

**根因（两条，性质不同）**：

1. **空烧 = 等满 `idle_wait_sec=1800`**（`_run_auto` 的空队列分支）。清单里已经**没有会自己变好的活**
   （`completed` = 本段跑满等人重导包；`not_offline` = 人把课固定在离线之外），只有人介入才复活——
   但这些态与 `no_pack/held/busy` 走的是同一条 1800s 的线。
2. **收工后保活不停**：`_keepalive_stop` 全仓**没有任何一处 `set()`**；`_run_auto` 的六条 return
   与 `run()` 的点名路（`CFG.course` 非空，直调 `_run_batch`，**不过 `_run_auto`**）都没有收工语义。

**诚实账（不要误读）**：保活线程是 **daemon**，停它**不影响 kernel**，更**不影响 TPU**——它的实际
危害是日志噪音 + 跨轮次线程泄漏。Kaggle 上「不结束 kernel 就继续烧」是**平台约束**（无对应
`unassign` API）。本节的默认行为只把空烧从 29 分钟压到 **300s**；`shutdown_kernel_on_exit=true`
（默认关）才 `os._exit()` 结束 kernel 进程，而**杀 kernel 是否让 Kaggle 释放会话/TPU 未经验证**。

**落地**：

- **判据**（`remote/offline_boot.py`）：新增 `TERMINAL_STATES = {completed, not_offline}` 与纯函数
  `all_terminal(rows, served)`；`resolve_courses` **增加第三个返回值 `manifest`**（原始 hub 行——
  `picks`/`blocked` 都不带 `state`，而判据要它；且 `_run_auto` 走到空队列分支时 `picks` 恒空）。
  `_run_auto` 在 `mode != "drain"` **之后**插终态窗口，用**独立**锚点 `terminal_since` 与
  **独立**预算 `idle_wait_terminal_sec`（缺省 `IDLE_WAIT_TERMINAL_SEC=300`，走 `_num` ⇒ `0` 合法）。
- **★ 判据必须并上「本会话已跑过这份包（同 sha）」**：现场那门 `x21-psh-b` **没进**
  「不可领/不可抢」日志 ⇒ 它是 `claimable` 行，只被 `served` 过滤器挡下（`state=ready`）。
  **只判 state 是终态修不掉现场**——这是首轮评审（`plan/offline-worker-graceful-exit.plan.md` §7 R2）
  抓出的第一版设计漏洞。
- **收工即停保活**：落在 **notebook**（`ipynb/battle.offline.ipynb` cell 1）——两条路的唯一公共层。
  `_run` 的 `try/except/else` 外包 `finally`：`_keepalive_stop.set()`（异常路径也停）。
  ⚠ **勘误**：`set()` **不会**触发 Colab 的 `runtime.unassign()`——那个分支只在看到哨兵文件
  `/tmp/battle-halt-request` 时才调，`is_set()` 只让 `while` 退出。
- **保活单例 + 去重**：`if "_keepalive_stop" not in globals(): …` + `_keepalive_stop.clear()`；
  起线程前 `any(t.name == "keepalive" and t.is_alive() …)` 去重（同一个 kernel 重跑 cell 才不多起线程）。
- **新 CFG 键**：`idle_wait_terminal_sec`（300，进 `CFG_KEYS`）· `shutdown_kernel_on_exit`（False，
  **不进** `CFG_KEYS`——那元组的语义是「`run()` 会读的键」，它只有 notebook 读）。

**没有动的**：hub 侧判据 / `queue_mode` once·drain 语义 / 轮内打点 / 心跳周期（60s）/
`_run_batch` 的 per-course `finally`（租约与心跳本来就在那里生灭，覆盖全部出口 ⇒ 收工序列里
再 release/停心跳是**空操作**，故不写）。**P2 条件触发**：若真机出现「本段已收工但 hub 上 hold
仍 live 且 `expires_in` 持续被续」，再审计 `_run_batch` 的异常出口是否都 `done.set()`。

**回归面**：`resolve_courses` 的签名变更（二元组 → 三元组）波及 `tests/common/test_offline_task_queue.py`
的全部 fake 与 `e2e/test_auto_handoff_e2e.py` 的两处解包；e2e 那个「三门课全 `end_it_reached`」
的用例必须显式给 `idle_wait_terminal_sec: 0`，否则按缺省等 300s（挂 5 分钟）。

## §69 补传腿「忙等修复 + 独立进程」：`_repost` 降为工作项 / 欠账落盘 / `DelivererProcess`（plan/offline-deliver-isolation P0+P1，2026-10-07）

**触发**：云机 `x21-psh-b` 530 起 PPO 单步 `0.186 → 5.26 → 7.40 s/step`（慢轮诊断给墙钟 ≈**40×** 于
编译+追踪+拷贝之和 ⇒ 设备没换、没重编译，是**训练线程被抢 CPU/GIL**，隧道恢复即自愈）。
诊断 → `plan/tpu-cpu-silent-downgrade.plan.md` §9/§10；设计与两轮评审 → `plan/offline-deliver-isolation.plan.md`
（§9 一审 · §10 二次评审六条 · 本文件是落地后的事实记录）。

**根因（代码级）**：`_repost` 是**唯一一个「只唤醒、不消费」的标志** —— `_drain_loop` 认它当唤醒源，
`_sync` 探活失败又把它放回 ⇒ 内层 `while` 立刻退出、**无 work 分支、不进 `wait`** = 100% 核自旋
（实测 0.6s 空转 **50085 圈**）；且忙等期间这条腿**一行日志都不打**（既不 wait 也不干活）。

**P0 落地（`remote/offline_deliver.py`）**：

1. **判据换成正不变量探针**：`_idle_spins` 只在「这一圈既没干活、也没 `wait`、也没收线」时 +1 ⇒ 修好后
   **该分支不可达** ⇒ 断言 `== 0` 是**确定性**的（无窗口、无容差、无 sleep）。`_drain_ticks` 只作埋点
   （它每 `DRAIN_TICK_SEC=0.5s` 超时唤醒仍会涨，「窗口内不增长」在绿实现上就是假的）。
   顺序纪律：**先落计数器（不改行为）⇒ 在未修代码上确认红 ⇒ 再修**。
2. **`_repost` 从唤醒条件降为工作项 + 持久集**：只有真正被 `_post_artifact` 处理过且返回 `ok`/`skip` 的才销账；
   被 `sync_cap` 截断在外的、返回 `stop` 的**一律留着**（重投有意让位于真积压）；`close()` 的唤醒条件补
   `_repost`（旧代码同病：段末只剩 repost 而 backlog 空 ⇒ 线程直接收线、repost 被丢）。
3. **欠账必须是磁盘状态**：`delivered.json` 加 `owed_reposts`（未送达的重投——那一轮**早已记账**，只靠内存
   ⇒ 下次会话 `pending()` 不再含它 ⇒ hub 侧该轮 `eval_rows` **永久缺失**）+ `rejected`（按 `weights_fp` 校验，
   只对「被拒过的」那几轮读权重，`pending()` 的语义与开销不变）；送达即销账；段末/子进程退出仍有未销项
   ⇒ **响亮一行**（`… 已记进 delivered.json 的 owed_reposts，下次会话会自动补`）。
4. **毒丸项**：同一 `it` 连续 3 次异常 ⇒ 记进 `_rejected`（带原因）并销账（持久集下否则每次唤醒重抛 +
   整趟 `_push_backlog` 中止）。
5. **埋点**：每轮一条 `[deliver] … cpu=+x.xxs ticks=… idle=… pending=… repost=…`（`os.times()` 的
   进程 CPU 秒**差值**）。云上判 H6a/H6b 的唯一判据就是它（与已有 `ppo_sec` 同屏看）；
   **P0 与 P1 都要重新导出 `code.zip` 才生效**——在飞的包里连埋点都不存在。

**P1 落地（进程隔离）**：

* `remote/deliver_worker.py`（新，子进程）：控制通道（JSONL 增量 + 半行缓冲）、状态面、idle 三合一 + respawn、
  tick 预算、`stop` 预算、**stdin EOF 判父死**、boot ok 握手；`DRAIN_FLUSH_SEC`/`DRAIN_TICK_SEC` 与主模块同源。
* `remote/deliver_proc.py`（新，父侧）：`DelivererProcess` —— 与 `OfflineDeliverer` **同接口**（`DelivererLike`
  Protocol：`start`/`submit_round`/`submit_eval_round`/`submit_final`/`close`/`status`/`pending`/`course`）·
  `make_deliverer(mode)` · **sticky 降级**（子进程起不来 ⇒ 线程模式，补传仍然送达——老包没有新模块，
  这是上线后的**常态**，不是异常）· 状态面 = 磁盘（`delivered.json` + artifacts）+ `deliver-status-<run_id>-<ts>.json`
  + 父侧自持的 `restarts`；`drain_alive = proc.poll() is None`。
* 为什么两个模块：**LOC 预算**（单文件代码行 <1000；`offline_deliver.py` 已 999 物理行）——不是设计偏好。
* `remote/plan_handoff.py::open_run_context` 装配 + `mode=` 进启动日志（落地面 `DelivererLike | None` 替掉
  `OfflineDeliverer | None`，`plan_run.py` 的顺序不动）。

**实现中抓到的两个真 bug（两轮评审都没抓到，慢层用例抓到）**：

1. `close()` 先关 stdin ⇒ 子进程把「段末 flush」误当「父进程已死」直接退出 ⇒ 修 EOF 与 `stop` 的优先级
   （收线前必须先给 flush 机会）；
2. 子进程收线时若 sync 推不动会等满预算 ⇒ 改成「**一趟推不动就收线**」（`budget` 是上界，不是目标值）。

**测试**：快层（假 opener / 假 `Popen`，`tests/remote/test_offline_deliver_async.py`）+ 慢层（真子进程 +
真 HTTP，`tests/remote/test_offline_deliver_proc.py`，5 例，全部显式 `pytest.mark.time_budget`）。
慢层规模刻意压小：**8 次 python 启动会把邻居用例顶红**（实测 `remote_iter` 那条对 0.3s 判据的用例），
故只留 5 例真 spawn，其余用「可注入的 spawn 函数」在快层跑。回归面：`_idle_spins == 0` 不变量 ·
重投跨会话续投 · 毒丸销账 · 子进程死 ⇒ sticky 降级但补传仍达 · **`plan_run` 三条收尾路径的
「`deliver_final` 先于 `close_delivery`」源级闸**（换实现不许动调用方，§4-D5）。

**门禁**：nn python gate **3747 passed / 0 failed**（ruff + mypy 过）。顺带修掉
`e2e/test_auto_handoff_e2e.py` 里「赌开发机开着 dashboard」的用例（在 HEAD worktree 上复现为红，
改法 = 加自己的假控制台，与同文件兄弟用例同形）。

**决策** → `DECISIONS.md` §2026-10-07-goalnn-offline-deliver-isolation；**未做（显式）** = P2
（`_eval_rows_for` / `_row_for` 的增量读，33MB 全量解析；不在本次范围）。

---

## §68 未完成就发得出去：在飞的活也发**备份副本**，空闲 worker 不再空转（用户口径，2026-10-06）

**触发**（用户报障，Kaggle 真机）：新 worker 上线后 `polling hub (no job yet …)` 刷了一两分钟，
**重启 trainer** 才领到活。用户口径（原话）：

> 按优先级表派任务，只要没有回传结果都是没完成，都能发给 worker 竞速！！！

**根因（机制链，逐条落在代码上）**：

1. 空闲 worker 的候选只有**可领取池**（`hub/store_ledger.py::claimable_job_ids`：pending ∧ payload 在盘
   ∧ 无 `result` ∧ 无 `fail.json` ∧ 未熔断 ∧ **无活租约**）——「在飞」的活对别的 worker **完全不可见**；
2. 而「活租约」的死活判据是 `_lease_state`（TTL 未到 **或**心跳仍在），心跳住在**独立线程**
   （`remote/job_round.py::_hb_loop`，每 `HEARTBEAT_SEC=60s`）⇒ 主线程卡死（D 状态 / 挂住的挂载点
   ——§2026-10-06 那两条同族事故）时租约被无限续，这份活**谁都领不到**；
3. 也没有出口：`cancel_unsettled_jobs` 明确**不撤在飞**（2026-10-03 用户裁决「不管在算的，只管没领的」）；
4. 于是唯一解法是训练侧重启 —— `trainer/dispatch_queue.py::RUN_ID = secrets.token_hex(8)` 每进程随机 ⇒ 同一轮
   重发布换一个 **job_id**（`common/job_identity.py`），新身份自然可领。「重启 trainer 才行」不是巧合。
   设计里其实早有那张表：`job_priority`（`STRAGGLER_SEC=180s` 起 = 掉队救援 `high` / claimed = `medium` /
   ready = `low`）与 `claim(mode="backup")` 机制都保留着（§30 的 P3「竞速**判定**退役、机制保留」），
   但 **pull 线从来没接上**：只有 push 腿用（`remote/push_dispatch.py::_backup_target`），而 worker 的
   `acquire_job` 对每个候选**硬写 exclusive**、`peek` 又永不返回在飞 job —— 表在、线没接。

**落地（三条全是接线，不是新机制）**：

| 面 | 变化 |
|---|---|
| `hub/store_ledger.py` | `_unfinished_pending()` 成为**唯一筛子**；`claimable_job_ids()`（∧无活租约）与 `inflight_job_ids(not_held_by=…)`（∧有活租约）是同一份判据的两个视图 |
| `hub/queue_claims.py::peek_jobs` | 每课程仍**至多一个**候选：池里有人 ⇒ `mode="exclusive"`；池空 ⇒ 在飞集 ⇒ `mode="backup"`（`not_held_by` 排掉请求者自己握着的那份） |
| `remote/job_lifecycle.py::acquire_job` | 按候选自带的 `mode` 认领（未知值回退 exclusive）；`remote/job_round.py` 对 backup **不打** `/start`、`/ready` 不报身份 |

**为什么 backup 副本不能打 `/start`**：它会覆写 `_computing`/`_claimed` 的 worker 与时刻 —— 而
`computing_at` 是**掉队阈值**（掉队救援的唯一时基，R2-C1）。备份打一下就把**主人**的掉队时钟重置成
自己的开算时刻：救援被自己人压住（正是本条要逃的形状）。`/ready` 会顺手写 `_last_heartbeat`，那是主人
孤儿判据（`_lease_state`）的输入 ⇒ 备份只报「算完了」，不报身份（`worker_id=""`）。

**不做的事（明确边界）**：

* **不设 hub 侧副本上限**（不做 pull 腿的「1 主 + 1 备份」计数）：用户口径是「都能发给 worker 竞速」，
  而副本数天然被**空闲 worker 数**封顶（一个 worker 一轮只握一份活）；上限那套住在 push 腿
  （`push_dispatch.backups_per_course`），pull 线要的是「没有空闲卡空转」。
* **不恢复竞速判定**（`race_decision` / 广播）：那是 §30 删掉的**无排序**重复烧卡；这里是有排序
  （优先级表）+ 有前提（请求者空闲、且是它自己来 peek）的授权。
* **不碰**同日的两条机器级停滞上界（§2026-10-06 的一局上界 / 轮末扫盘上界）：本条的持有人**还活着**
  （心跳在），那是另一条并行修的因；两条叠加才是「卡住的活也不会把整条腿绑死」。

**门禁**：`tests/hub/test_priority_schedule.py` 七条新用例（两视图对称 · 熔断与已落盘仍被拦 ·
peek 发备份候选 · 池优先于副本 · `acquire_job` 按候选模式认领 · 未知模式回退 · 备份轮不打 start/ready）。
旧形状上这七条**全红**（A/B 工作树实测：`AttributeError: inflight_job_ids` / `KeyError: 'mode'` /
`['exclusive'] != ['backup']` / `on_ppo_start` 不是 None）。

**真机判据（下次云机会话读）**：新 worker 上线后 5–10s 内出现
`job … claimed [mode=backup]（无租约：先回传者胜，后到者 409 丢弃）`；同一 job 上两份回传——先到者
`result accepted`、后到者 `lost the race (409, 赢家已落账) — 本份丢弃`；hub 侧 `/admin/queue` 该 job
仍是**单一** inflight 行（备份不设租约）。

## §67 在线/离线状态切换闭环：pin 重新成为硬意图 + 离线 = 等待（plan/offline-online-status-switch，2026-10-05）

**触发**（用户 2026-10-04 报障两条）：

- ①「手动切成在线不稳定」——切了在线仍被离线盘抢回去（2026-10-03 §59 把 pin 的阻止力坍缩了）、
  进离线时撤掉的在线 job 回来不复活（`_cancelled` 即时闸按内存 set 判）、本机腿又把离线等待
  当收官写假 `run_complete`（`runtime ... 100%`）。
- ②「云机掉线后课程永久停摆」——死租约冻结全池（`_busy_locked` 把 stale/expired 也当忙）、
  无包腿烧满导包触发后新盘拿到 `give_up` 并把它加进 skip（本会话永久放弃）、导包窗口没有
  主人也不释放（窗口锚 `flipped_at` 且无超时活性口径）。

**五档权威（`authority_of`，唯一派生函数；读盘上派发记录 + 开课标记，不新增事实源）**：

| 值 | 条件 | 含义 |
|---|---|---|
| `pinned_online` | 标记在 ∧ `pinned ∧ mode=online` | 人固定在线：离线盘不可 claim/seize/翻模式 |
| `pinned_offline` | 标记在 ∧ `pinned ∧ mode=offline`，**或冷课无记录** | 人指定离线 / 历史冷课按离线 |
| `auto` | 标记在 ∧ 在表 ∧ `!pinned`（★P1-C 五轮：额外要求 `course in _stores`） | 自动池：claim 可翻模式、可抢在训在线课 |
| `not_offline` | 标记在 ∧ 冷课 `{online, !pin}` 记录 | 不在离线池（不开导包能力） |
| `stopped` | 开课标记不在（优先级最高） | 唯一 opt-out：claim 拒、默认清单不列 |

冷课派生**读盘**（R3-c：在线/pin 意图在冷课面也生效）；读盘失败退回缺省（无记录 ⇒ `pinned_offline`），
不把 500 带进清单。两个消费函数：`auto_handoff_allowed` = `authority == auto`（清单 `auto_handoff`/`seize`/
翻模式/无包入口）；`is_runnable_offline` = `authority ∈ {pinned_offline, auto}`（**claim 门 + busy 闸**——
★F2：busy 两处必须用它，只按 `auto_handoff_allowed` 会把 pinned_offline 静默漏掉「一拖一」）。
`auto_eligible` 降级为兼容别名（机械守卫钉「唯一读者」，新代码别用）。

**状态转换表（事件 → 动作【P0/P1 实现】）**：

| 事件 | 权威变化 | hub 动作 | 训练侧动作 |
|---|---|---|---|
| 开课（未选模式） | `auto, mode=online` | 无（就绪） | 正常入队 |
| 自动 claim（有包） | `auto → auto(offline)` | 建租约；翻 mode；撤未认领 job；记 `claimed_offline/by/at` | 下一轮边界见 `run` ⇒ 等待（§3.5） |
| 自动 claim（无包） | 同上 | 翻 mode + 触发控制台导包（409 `pending_export`）；**刷新 `claimed_at` 且写 `claimed_by`**；**新一轮交接 ⇒ 重置触发账本** | 同上 |
| 人切离线（pin=1） | `pinned_offline` | `mode=offline`；`claimed_offline=false`；`drop_jobs` 生效；**不撤租约** | 同上 |
| 人切在线（pin=1） | `pinned_online` | `mode=online`；**撤销租约**（墓碑）；清 `claimed_offline/by/at/flipped_at`；**不撤单** | 等待中的课自动续跑（§3.5） |
| 交还自动（pin=0） | `auto` | `mode=online`；同撤销与清理；不撤单 | 同上 |
| 停课（删标记） | `stopped` | 不新发租约（claim 409 `not_offline`；★F3 行为变更——此前 `mode=offline` 的停课残留仍可被领走）；在跑租约**不杀** | 该课在下次空闲拍退出队列 |
| 租约失联（> `OFFLINE_LEASE_STALE_SEC`） | 不变 | 清单标 stale + `claimable=true`；claim 自动接管（日志 `offline-lease-reclaim`）；busy 不再算它 | —（新盘照常 claim） |
| 租约过期（TTL） | 不变（mode 留 offline = U3 waiting） | 惰性清；可再领 | — |
| 段末跑满（`end_it_reached`） | 不变 | `completed_pack_sha` 落盘；不可再领（重导包 sha 变解封；★P1-7：盖章前校验 body 的 run_id/plan_sha256 与当前包相符） | — |
| 心跳收到 `revoked` | 不变 | — | **停止再 claim；当前段在下一个轮边界收尾**（旧 worker 照旧跑完，兼容降级） |

**离线租约围栏（六态 `lease_verdict`，签名不变 `(now, rec, worker_id)`）**：

| 顺序 | 条件 | verdict | claim | heartbeat | release |
|---|---|---|---|---|---|
| 1 | 无记录 / `expires_at<=now` | `expired` | 允许 | 409 `expired` | 幂等成功 |
| 2 | `rec["revoked"]` 为真（**不看身份**） | `revoked` | 允许（新主） | 409 `revoked` | 200（清墓碑；**仍需 token**） |
| 3 | `worker_id` 相同 | `mine` | 续上 | 200 | 200 |
| 4 | `now - beat_at > 180s` | `stale` | **自动接管**（不需 `takeover=1`） | 409 `taken` | 409 foreign |
| 5 | 其余 | `foreign` | 409 `held` | 200 | 409 |

顺序理由（写死在代码注释）：`revoked` 排在 `mine` **之前**（老主心跳拿 409，不是续上）；`mine` 排在
`stale` **之前**（同一 worker 静默后回来续自己的租约判 `mine`，cell 中断重跑不被自己的墓碑/静默挡在门外）。
`beat_at` = 最近一次心跳（**心跳必须同时刷 `beat_at` 与 `expires_at`**，否则持续心跳的活主会被判 stale）；
旧记录无 `beat_at` ⇒ 用 `at`。常量 `OFFLINE_LEASE_STALE_SEC = 180.0`（= 3×心跳 60s，与 job 侧
`ORPHAN_GRACE_SEC` **同值不同义**：job 侧 = claim 后**零心跳**；离线段 = **连续静默**——别照抄 job 侧
`_lease_state`），env `BCITY_OFFLINE_LEASE_STALE_SEC` 覆盖；住 `task_pack.py`（叶子判据自己用，不向上 import）。
墓碑（`revoked=True`）**只对新 worker 有效**：`remote/` 全目录零 `revoked` 匹配、旧 `_beat` 只按 `expired`
二分 ⇒ 旧云机不会因它停算力；保留记录的理由 = 新 worker 下次心跳收 409 `revoked` 并在轮边界收尾。

**六轮评审定案（本节实现契约）**：

- **F1 再发布 = 复活按账本净态**：生产写者是 `remote/hub_client.publish_job`（磁盘 IPC，无条件追加
  `job_pending`；`store_ledger.publish` 生产零调用）。`_claim_locked` 命中 `_cancelled` 时**折叠该 jid 最后事件**：
  `job_pending` ⇒ `discard` + 放行；`job_cancelled`/`job_completed` ⇒ 照旧拒。用例必须用生产写者构造。
- **F2 busy 闸活性口径**：两处消费点都改 `is_runnable_offline`。两条腿只算有活性的东西：别的课租约
  仅当 verdict ∈ `{mine, foreign}`（未过期 ∧ 未 stale ∧ 未 revoked）才算忙；别的课交接窗口锚
  **`claimed_at`**（每次 pending_export claim 刷新）且窗口 ≤ `AUTO_HANDOFF_PENDING_SEC`(900s)。
  ★锚点分叉是有意的：busy 用 `claimed_at`（可刷新），`stall_verdict` 的 `pending-export` 仍锚 `flipped_at`
  （活跃重试不触发停滞告警，但也不该把死盘一直算作忙）。`pinned_online` 课**不占别人的闸**（限制只作用于**被检查方**）。
  ⚠ **2026-10-07 已取代**（见 §71）：busy 锚改回 `flipped_at`（`claimed_at` 被重试者自己刷新 ⇒
  逃生门失效，现场把 ready 的 k10 锁了十几分钟）；豁免面从「`pinned_online`」扩到「**所有不在
  离线池的课**」（停课/冷课残留同样清不掉）。`stall_verdict` 锚不动。
- **F3 停课/冷课 claim 409 `not_offline`**（行为变更）；但 `/offline/tasks` 的**取包端点不拦 `stopped`**
  （正在跑的会话停课后仍要能重取包；冷课无标记存量路径照发，`test_task_pack_cold_course_still_served`）。
- **F4 新一轮交接 ⇒ 重置导包触发账本**：「新一轮」= 换 `worker_id` **∨** 距上次 claim 超
  `AUTO_HANDOFF_PENDING_SEC`（`.worker-id` 持久在 `<work>/.worker-id`，同机重开会话沿用同一 id ⇒
  只判换主会漏「同主回来」，照吃前任烧满的 `give_up`）。
- **F5 墓碑 holder 形状定死**：`holder_info` **返回**墓碑（`revoked=true` + `silent_sec`/`stale` 全字段，
  清单渲染 `held-revoked`）；`offline_leases()` 面向 `/admin/offline` **保留** revoked 条目（不静默删）。
  `reason` 文案新增 `pinned: ...`、`held-stale: <id>（静默 Ns，可直接接管）`、`held-revoked: <id>（已被撤销，可直接接管）`。
  pinned_online 行**照发**默认清单（`claimable=false`、`seize=false`、`reason=pinned:`）。
- **F6 authority 全组合**：见上表；`add_course`/发现路径同步 `parked`（R3-a 纯 bugfix）；
  `stall_verdict` 吃 authority，静音**只给 `pinned_online`**（R3-e）。

**P1-7 撤销后回传的处置（R3-f）**：`pinned_online` 期间到达 `/offline/artifact` 只落 `offline/<run_id>/`
与离线账（供导入参考），**不推进活动权重**（`store_offline_artifact(..., advance_active=False)`；镜像/归档照落）；
`/offline/result` 的 `end_it_reached` 必须用 body 已带的 `run_id`/`plan_sha256` 与**当前包**（索引同字段）
比对相符才置 `completed_pack_sha`——否则只记「旧包段末到岸（不盖章）」，应答加 `completed_sealed`。
包读不到/缺项 ⇒ 不判、照旧盖章。`pack_index_meta` 生产导出器写 snake_case（历史夹具 camelCase ⇒ 两套都读）。

**P1-9 清单 held 行进 blocker 预算（R3-g）**：`resolve_courses` 签名改为
**返回 `(picks, blocked)` 元组**；`blocked` = 被**非自己**有效租约持有的行 `{course, holder, expires_in}`；
`_run_auto` 在 `if tasks:` **之外**新增分支「tasks 空但 blocked 非空 ⇒ 退避再问、重置 `idle_since`、
不占 idle 预算」（仍查停机信号/会话预算）。与既有 `_run_batch` 的 `leases["blockers"]`（tasks 非空时的
交接中间态）**同名不同物**，别接错。

**训练侧：离线 = 等待（不是收官）**：`ROUND_OFFLINE_EXIT` → `waiting(...)`（`loop_plan.WAIT_OFFLINE`，
排在 finished 之后、inflight 之前）；`loop_serve._settle_rounds` 跳过离线课（不写 `run_complete`/PAUSE）；
`loop_lifecycle.run` 离线 ⇒ `it -= 1; sleep(WAIT_RETRY_SEC)` 退避重问（不 return，否则写假 `run_complete`）；
日志去重（`_offline_note`），每模式状态只喊一次。复原前提 = trainer 以 `--rollout-src auto` 启动
（显式 `run`/`node` 由 `loop_transport._warn_explicit_source_blocks_restore` 声明「自动复原不支持」，去重）∧
`courses.<课>.run_iters` 被删。回灌后引擎热复用，无需停开课。

**兼容**：旧 hub × 新 worker（新 reason 缺席 ⇒ 旧映射）；旧 worker × 新 hub（心跳 409 `revoked` 不改旧码，
照旧跑完；首写幂等丢弃重复回传）；旧 `dispatch.json`（v1）零迁移（authority 从既有 `pinned`+`mode` 派生）。

**存量盘点（P1-7）**：2026-10-05 全仓 `find -name offline-dispatch.json` = 只命中 pytest 临时目录
（6 份 `pinned=true` 均为测试瞬态物）；真课程目录零记录，`nn-training/battle-offline/` 只有 `.worker-id`
⇒ 上线当天**无存量 pinned 课**、无课被 pin 回摆影响。

**读数（2026-10-05）**：nn python gate **3672 passed / 9 skipped**（ruff + mypy 过）· e2e
`test_auto_handoff_e2e.py` 112 passed（T1–T8，含六轮 F1 生产写者反探针）· dashboard **1400 pass / 0 fail** +
typecheck + 三份 bundle。用例：`tests/hub/test_auto_handoff.py`（42）+ `tests/hub/test_offline_backfeed.py`（新 3）+
`tests/common/test_offline_task_queue.py` + `tests/trainer/test_offline_leg_retired.py` /
`test_loop_plan_waiting.py` + `dashboard/tests/{web-course-status,state-read-freshness}.test.ts`（新）。

**指针**：决策 `DECISIONS.md` §2026-10-05-goalnn-offline-online-status-switch；控制台侧 → `docs/nn/console.md` §31；
计划 `plan/offline-online-status-switch.plan.md`（六轮评审修订版 F1–F6）。

## §66 云端 worker 身份命名：`kaggle-c` / `colab-t` / `aistudio-o`（本机 `local`）（plan/worker-name-readable，2026-10-04）

**触发**（用户 2026-10-03）：dashboard PPO 贡献度里的 worker id 是 `hostname:pid`——Kaggle/Colab
容器的 hostname 是平台随机串（`2f3dd8b0e0e2:4128`），既不表环境也不表连接方式。用户裁决六条：
格式 `{env}-{link}`；历史 id 原样不映射；纯自动名（不加 `--worker-name`）；环境判据 = **尝试读平台
secret**（不是看目录）；同一环境不会同时有多台云机 ⇒ 不做重名消解；`local` 不带 link 段。

**判据（唯一实现 `nn-training/common/env_probe.py`，纯函数）**：

* env 按 `kaggle → colab → aistudio → local` 顺序，先命中先算：`import kaggle_secrets` /
  `import google.colab.userdata` **能导入即命中**（与 key 有没有配无关）；AI Studio 无 secret
  机制 ⇒ `/home/aistudio` 存在；都不中 ⇒ `local`。
* **只 import、不调用 getter**（`get_secret` / `userdata.get` 一次都不碰）；任何 import 异常
  （含非 ImportError 的坏包）一律否定且**绝不抛**。因此**不需要** notebook 的
  `_platform_net_env` 绕代理上下文（那是为**取值**的请求存在的；import 不发网络）。
* link：`o` = `offline=True`（worker 的 `role=ROLE_OFFLINE`，由 `CFG["offline_worker"]` ⇒
  `--offline` 追加；当前无 notebook 设置该键）；`t` = hub URL host ∈ `100.64.0.0/10` 或
  `.ts.net` 域名；其余（含空/垃圾 URL）⇒ `c`。

**身份链与零状态**：`remote/job_lifecycle.py::worker_tag(offline, hub_url)` 是唯一产生点；
`worker_loop` 启动时**算一次**，随后**显式下传**——`post_result(worker_id=)` 进 `X-Worker-Id` 头、
`UploadTask.worker_id`、`report_job_failure(worker_id=)` 进 body；缺参调用点回退 `worker_tag()`
（旧调用方/测试逐字兼容）。**没有模块级 memo**：`common/` 层契约禁模块级可变状态，
`job_lifecycle` 拆分守卫禁顶层状态与 `global`（`tests/remote/test_job_lifecycle_split.py`）。
名字就是账本里的一个字符串 ⇒ hub 记账与 dashboard **零改动**（贡献度 PPO 组既有 `machineOf`
剥 `:pid` 的按机器归并：新名不含冒号 ⇒ 恒等退化）。

**同名观测守卫**（前提「同环境单台」的痕迹）：`hub/http_face.py::HubHandler._watch_worker_source`
——worker 名 → `(来源, 末次秒)`；同名在 `WORKER_SEEN_WINDOW_SEC`（180s）内换了来源（既有
`attributed_source`：回环对端 + `CF-Connecting-IP`）⇒ 一行告警，`WORKER_SOURCE_WARN_THROTTLE_SEC`
（60s）节流。**只观测**：不改名、不入账、不分配后缀。挂在 `hub/schedule.py::_get_peek` /
`_post_claim`。**已知盲区**：两台**本机** worker 同名（`local`）且同源（127.0.0.1）⇒ 静默；
且 `_workers` 合并后 `active_worker_count()` 读 1 ⇒ 避让链闸（`may_avoid_stale_holder` 需 ≥2）
行为变化（plan O4 记档）。

**push 腿不受影响**：`battle.cloudflared.ipynb` 走 push（`push_port: 8790` + `push_bootstrap`），
身份 = `push:<rl-config 节点 id>`（人起的名，如 `kaggle-gpu`），不经 `worker_tag()`。故当前
部署里本命名的实际输出集中在 **`-t`**（`battle.tailscale.ipynb` 的 pull worker）与 **`local`**；
`-c` / `-o` 是判据表保留的未来档。

**字段验证（人在真机）**：worker 启动日志里的名字应与其环境/链路一致（本仓不能替真机签名）。

**回归**：`tests/common/test_env_probe.py`（20）· `tests/remote/test_worker_name.py`（6）·
`tests/hub/test_worker_name_guard.py`（3）· `e2e/test_worker_name_ledger_e2e.py`（1）。
**指针**：plan `plan/worker-name-readable.plan.md` · 决策 `DECISIONS.md`
§2026-10-04-goalnn-worker-readable-name · 控制台侧 `docs/nn/console.md` §27。

## §65 上传框必须排在 hub 重试之后：`files.upload()` 阻塞，抢在前头等于废掉自动取包（2026-10-04）

**用户报障**（Colab 现场日志）：第一次 hub 取包失败（hub 正在导包，回执「已替你触发一次重导，
稍后重试」）就**弹出上传框**——「破坏了多次重试取包机制。应改为多次重试失败后才要求手动上传」。

**根因**：`obtain_pack` 等待循环里弹框的门只有 `not prompted ∧ wait_s > 0` —— 第一拍 hub 试
一次失败后立刻为真。而 `files.upload()` 会**阻塞**在交互上（等人选文件/取消）⇒ 循环停在框上，
后面 `hub_tries` 轮重试（现场 hub 正要导包）全被切断；hub 稍后导出也取不到了。

**修法**（`remote/offline_boot.py`）：弹框门加 `hub_parked or not hubs` —— 先让 hub 试满
`hub_tries` 轮（转「等上传」模式）**才**弹一次；没配 hub 时无重试可破坏，照旧立刻弹。等框
期间每轮照样扫落点（`find_uploaded_pack`），用户随时手动传的包不会漏。

**回归**：`tests/remote/test_offline_boot.py::test_upload_prompt_comes_only_after_the_hub_tries_are_exhausted`
（调用顺序：3 轮 hub 全部先于唯一一次 prompt）。notebook 说明书两处文案同步。

**门槛**：nn python gate 3611 pass/7 skip（ruff+mypy 干净）。

## §64 云机续领「自己的租约」：清单 claimable 不认自己，把自己锁到 900s TTL（2026-10-04）

**用户追问**（Kaggle 现场）：云机反复「清单 3 条 ⇒ 队列为空」取不到 job，重跑 cell 才取到；
「colab 我已停机，也做过离线切在线、停课重开等操作，为什么还持有租约？？？ 还有另外两个
在线课程，都没有离线 worker 抢占过，为什么也拿不到？」——两个机制 + 一个真缺陷：

- **租约的生命周期**：`_leases` 是 hub 内存态（`queue_offline.py`），只在 ①显式 `release`、
  ②**900s TTL 惰性过期**、③hub 重启 时消失。**切模式、停课都不动它**——Colab「停机」
  若没走正常退出（最后一段没跑到 release），租约就挂到 TTL；01:05 落在窗口内、01:13 过期
  即恢复，与现场时间线吻合。
- **一拖一 busy 闸的连坐**：`_busy_locked(course)` 看「**别的**课有没有活租约（或导包窗口）」
  ⇒ 只要 x20-adv-acc 的 Colab 租约还活着，另两门 auto 课（encl/hurt）的 `claimable`
  一律 False（拒因文案 `busy: x20-adv-acc 正在 <worker> 上跑`）——这就是「没人抢过也拿不到」。
- **真缺陷（本次修）**：hub 早就为「同一 worker_id 回来」备了 `lease_verdict == "mine"`
  续领档（评审 G1 的原始动机：Kaggle 十几分钟的会话白等 900s 等于整段废掉），云机侧也有
  持久化 `.worker-id`——但**清单行的 `claimable` 把任何持有者（包括自己）一律排除**
  （`auto_claimable` 的 `holder_present` 判据），客户端从不去试 ⇒ 自己把自己锁到 TTL。

**修法**（`remote/offline_boot.py`）：

- `resolve_courses(..., worker="")`：没有可领的课、而某几行 `holder.worker_id == worker`
  （且非 seize、过得掉 served/skip 过滤）⇒ 照领（hub 判 `mine` 直接续上）；
- `_blocked_note` 追加剩余 TTL：`持有 <worker>（Ns 后过期）`——「还要等多久」直接在云机日志里；
- `_run_auto` 把 `worker_id_of()` **hoist 到取清单之前**（认自己租约的前提）。

**回归**：`tests/common/test_offline_task_queue.py::test_resolve_courses_renews_my_own_stale_lease`
（老调用形态 ⇒ 空队列 + 逐行原因含剩余 TTL；带 `worker` ⇒ 只续自己那句、别人的仍不动）。

**门槛**：nn python gate 3610 pass/7 skip（ruff+mypy 干净）。

## §63 抢占在训在线课必须重导包：判「包是否还代表当前起点与代码」（2026-10-04）

**用户报障**：「如果只在开课时生成离线包，然后手工转为在线模式，那么训练中途被离线 worker
抢占后，这个课程在线训练的权重和 opt 不就全丢了吗？」——**属实**，两个放行口叠加：

① 自动导包的规则表第 ⑥ 条是「已有包 ⇒ 不导也不作废」（为「热切不是重开课」写的）；
② **有包**那条 claim 腿（`note_claim` 翻 mode）**从不问控制台**——只有**缺包**那条腿
（`_claim_without_pack`）才触发导包。

而离线腿的续跑锚点只认「云机回传 / 人工导入」的轮次（`queue_resume.resume_sources`），
**看不见本机在线轮** ⇒ 云机拿到旧包 = 回到**旧起点**重跑（在线的权重与 Adam 动量白丢），
包里的 `code.zip` 还是**导出那一刻的代码**（开课后改过代码 / hub 带新代码重启过 ⇒ 云端跑旧代码）。

**修法**（判据全在控制台：包是否仍代表当前起点与当前代码）：

- **规则表 ⑥/⑥'**（`dashboard/src/server/actions/course-mode.ts`）：包的 mtime **不早于**
  「活动权重 `tmp/<课>/weights.json` 的 mtime」**且不早于**「`code.zip` 源文件最大 mtime」
  ⇒ 复用；任一更旧 ⇒ **作废 + 重导**（回执点名是哪个维度旧了）。
- **代码新鲜度**（`bundles/export.ts::newestCodeMtimeMs`）：扫 `nn-training` 的 `.py`/`.jsonc`，
  排除 `tmp/weights/__pycache__/tests/` 与一切点目录 —— **与 `remote/hub_client.py::pack_code_zip`
  同表**（跨语言逐名对账用例钉住）。**不比对 commit**：打包器明说「含未提交修改」，HEAD 相同
  不代表字节相同；mtime 对「改一行」也敏感。多扫只白重导一次，漏扫才会拿旧代码跑——所以
  排除表故意只做等价、不更严。
- **hub**（`hub/offline.py::_ask_console_freshness`）：**有包**的自动课 claim 成功也要请控制台
  核对新鲜度（与缺包触发共用同一套节流/上界账本，claim 成功已把账本清零 ⇒ 每次新抢占问一次）。
  控制台的作废是**同步**的（`renameSync` 在本次 HTTP 响应内完成）⇒ 云机随后取包 404、按设计
  等新包——**竞态在响应返回前关闭**，不需要另设「翻牌时间闸」。

**被否决**：(a) 让 `resume_anchor` 去扫本机在线轮——本机增量只有「活动权重 + 每轮
`ppo_ckpt_remote`」，没有 `row.json`（会破坏「同轮齐全」语义），且**代码维度它救不了**：
任务包是唯一携带代码的通道；(b) 改 `import_bundle` 起点落位（同 §62 否决）；(c) 维持「只在
开课/重开课重导」——正是本 bug。

**回归**：`dashboard/tests/course-mode-bundle.test.ts`（纯表 3 例：权重旧 / 代码旧 / 两个都旧；
扫描与 python 打包器对账 2 例）· `tests/hub/test_auto_handoff.py`（有包 claim 问控制台 +
不可达降级 + 非自动课不问；autouse 桩防测试真打开发机的控制台）。

**门槛**：nn python gate 3608 pass/7 skip · dashboard `typecheck` + 1317 pass/0 fail。

## §62 自主段起点动量必须种子进 blob_cache：`opt` 离线件与「只声明可兑现的 sha」（2026-10-04）

**症状**（Colab TPU，离线盘抢占在线课 x20-adv-acc，计划 it195→it250）：rollout 每轮正常
跑完 184 局（33s），紧接着 **PPO 起步前**失败——

```
[run] /jobs/1f05d5db170855c3/blob?name=opt: 瞬时失败('ValueError("unknown url type:
      \'/jobs/1f05d5db170855c3/blob?name=opt\'")') — 2s 后第 2/3 次重试
...
[run] it196 第 3 次失败（瞬时）：… 重试 3 次仍失败 …  ——自主段在 it196 处失败
```

**根因（两条，都在「自主段没有下载通道」这条既定前提下）**：

① **字节没有进 blob_cache**。合成轮由 `plan_run._run_iteration` 用 `run_job("", "")` 驱动
（`base_url` 恒空 = 无下载通道），`_resolve_blob` 的本地源只有 `blob_cache/<sha>` 与
`preloaded`。而起点 `opt.tar` 的字节无论躺在哪（包根 `opt.tar`、产物 `it-N/opt.tar`、
job 目录 `blob.opt`），**消费者从不把它写进 blob_cache** ⇒ 第一轮解析 opt 就 miss ⇒
`download_blob` 拿到空 base_url ⇒ urllib `ValueError: unknown url type`（还被
`_get_with_retry` 当瞬时抖动退避重试 3 次，白等 6s+、文案完全误导）。

② **幽灵声明**。`_seed_start_checkpoint` / `plan_run`（两处接续分支）在没有本地字节时
`or manifest.opt_sha`——那是 **hub 侧字节的地址**，自主段无从兑现；更糟的是它属于
**旧轮次**（导出机的那个 it），接上来就是把错动量灌进训练。

**修法**（与 2026-10-03 的 ref 版同族、「字节随包 + 启动期种子」的第三条腿）：

- 新增 `plan_handoff._seed_opt_blob_cache`（与 `_seed_ref_blob_cache` 同规）：字节来源按序
  产物 `it-N/opt.tar` → 包根 `opt.tar` → job `opt.tar` / `blob.opt`；种进
  `blob_cache/<sha>`，**返回本地字节的 sha**（无字节 ⇒ 空串，绝不回退到 manifest）。
- 三个调用点：`_seed_start_checkpoint`（两条分支）、`run_loop.apply_resume_overlay`
  （hub 续跑锚点的 opt 也只落产物、不进 cache —— 同一族的潜伏缺口，一并堵）。
- `last_opt_sha` 语义收紧：**只声明本地可兑现的 sha**；没有就空串 + WARN（「本段按 Adam
  从头跑；要带走动量请重导任务包」）——与「绝不静默 warm-start」（D5）同一条纪律。
- `_get_with_retry` 开头拒空 `base_url`：确定性 `ProtocolError`（一次都不重试），
  正文点名两条最常见修法（包/锚点没带 blob 字节 / 在线腿没给 `--hub-url`）。

**被否决**：改 `import_bundle` 的起点落位 `it-{idx.it}` → `it-{idx.it-1}`。语义上更自洽
（包件 = W(it-1)），但既有用例明钉该落位，而消费者读的是包根 `init_weights.json` +
种子链 ⇒ 改它只增加爆炸半径；真正的缺陷是消费侧不看手边的字节。

**回归**（`tests/remote/`）：`test_offline_start_opt_reaches_blob_cache`（整段跑完 + 起点
动量在 cache + 以空 `base_url` 复现合成轮调用形态得 cache 命中）·
`test_seed_opt_blob_cache_sources_and_honest_sha`（三来源 + 无字节返回空串）·
`test_empty_base_url_is_deterministic_and_never_retried`（不重试、无「2s 后重试」日志）。

**门槛**：nn python gate **3606 pass/7 skip**（ruff+mypy 干净）。

## §61 `import torch_xla` 抛 `sympy.printing` 缺绑定：导入前补绑守卫（Colab TPU 真机，2026-10-04）

**症状**：Colab TPU 离线课程，rollout 正常跑完 176 局，PPO 起步即挂：

```
[offline] 未捕获异常 AttributeError: module 'sympy' has no attribute 'printing'
Traceback (most recent call last):
  ...
  File "/tmp/worker-code/remote/train_core.py", line 181, in run_training_core
    device_t = xla_device()
  File "/tmp/worker-code/worker/ppo/np_core.py", line 125, in xla_device
    import torch_xla
```

**为什么不是环境坏**（用户在同一台机器上实测）：

| 探针 | 读数 |
|---|---|
| `sympy.__version__` / `hasattr(sympy,'printing')` | 1.14.0 / **True** |
| `import torch_xla`（独立进程） | OK，2.9.0 |
| `import sympy.printing; import torch_xla`（独立进程） | **rc=0，OK** |

⇒ sympy 与 torch_xla 各自都正常；差别只在**失败进程内的形态**。

**根因**：失败进程里 `sys.modules['sympy']` 处于「已被 torch 的导入链引入（顶层）、但
`sympy.printing` 子模块**未绑定到父包属性**」的状态，而 torch_xla 的导入链假定
`sympy.printing` 已随包初始化绑定好（`import sympy` 时若子模块已在 `sys.modules`，
import 机制**不会**替你补父包属性）——于是踩 `AttributeError`。
（torch_xla 包内本身零 `sympy` 引用——已核 v2.9.0 源码；触发方在 torch 内部导入链，
版本 2.9 + Python 3.13 组合。）

**夹带病理（为什么难查）**：`remote/train_core.py` 在取设备**之前**先调
`xla_enable_compile_cache()`，它 `import torch_xla.runtime` 时踩的是**同一个** AttributeError，
却被 `except Exception` 吞掉、报成「不可用（…: 无 torch_xla）」——把「装了但导入炸了」
指成「没装」；真因只在第二次（`xla_device()` 的裸 `import torch_xla`）以裸 traceback 露面。

**修法**：`worker/ppo/np_core.py` 新增 `_ensure_sympy_printing()`——只在 `sympy.printing`
缺失时用 `importlib` 取回并显式赋给父包属性（幂等、绝不抛、sympy 不存在静默放过），
在**本进程第一次** `import torch_xla` 之前调用：

- `xla_device()`（原报错点）
- `xla_enable_compile_cache()`（训练路径上首个 torch_xla 触点，也是被吞的那次）

并把误导文案改为 `不可用（{type(err).__name__}: {err}）`（带真实异常，不再冒充「无 torch_xla」）。
`pyproject.toml` 的 mypy 第三方豁免补 `sympy.*`（它无 `py.typed`，与 torch/numpy 同册）。

**被否决**：① notebook/镜像里预导入一次——只修当前会话，换会话即复发；② 把 TPU 失败降级成
CPU 继续跑——正是 §2026-09-22「非 TPU 后端必须拒跑」所防的静默降级。

**回归**：`tests/worker/test_tpu_backend_guard.py::TestSympyPrintingGuard`（缺绑补回 / 已绑幂等 /
sympy 不存在静默三例）；ruff + mypy 干净；nn python gate 全绿。

## §60 「Colab TPU 只有 4 核算力」与并发口径校准：预留 4→2 + log 报核数出处（2026-10-03）

> ★ **2026-10-04 更新（小机器全给）**：用户校准「如果 cpu 少于等于 4 核，则使用全部 cores」
> ⇒ `cpu_worker_slots(4) = 4`（不再是 3）；5 核起才按 max(cores−2, 0.8×cores)。见
> `docs/nn/runtime-opt.md` §30 · `DECISIONS.md §2026-10-04-goalnn-cpu-slots-small-full`。
> 本节其余（配额是真口径 / 报出处 / 否决「按 24 核开 22 workers」）逐字仍有效。

**触发（误读现场）**：Colab TPU 离线跑 x20-adv-acc，log 里 `kind=iter rollout done in 34.909s｜
games=176｜workers=3`，而用户按「实例 24 核」推断 3 workers 不可能跑完 176 局。同一台机器上取证：

| 探针 | 读数 |
|---|---|
| `/proc/cpuinfo` | 24 个 processor（12 核 × 2 线程；AMD EPYC 7B13） |
| `os.cpu_count()` / `sched_getaffinity(0)` | 24 / 24 |
| `cgroup v2 cpu.max` | **`400000 100000` ⇒ 4 核**（`cpuset.cpus.effective=0-23` 全放开） |

⇒ `effective_cores() = min(配额 4, 亲和 24) = 4` 是**设计正确**：cgroup 配额才是「这台机器能给出
多少 CPU 时间」的硬口径（Kaggle 同款：宿主 224 / 配额 96——2026-09-25 的 2.3× 超订事故正是拿宿主
数当配额）。`cpu_worker_slots(4) = max(4−4, 0.8×4) = 3` 与 log 逐字一致；且 176 局（p50 0.52s）
÷ 3 ≈ 30s ≈ 实测 34.9s，池行 `spawned=3 / served=176 / fallback=0` 也证明全程只有 3 个 bun 进程
⇒ **workers=3 是真的**，不是日志假数。

**修法（用户校准 + 可读性）**：

- **预留 4 → 2**（用户逐字：「现在统一改为 max(cores−2, cores×0.8)」）：`CPU_RESERVE = 2` ⇒
  Kaggle 96→94、Colab 4→3、24→22、16→14、8→6；`rollout.cloudflared.ipynb` 的内联回退同步。
- **「修 log」= 报出处**：新增 `common.platform_utils.cores_note()` →
  `cpu_count 24 / 亲和 24 / cgroup 配额 4 ⇒ 可用 4`，挂进 `plan_run`「rollout 并发局数」行与
  `iter_rollout`「并发夹取」行。「可用核 4」过去会被读成「这台机器只有 4 核」——出处一起报出，
  这类误读当场消失。

**不做（被否决）**：忽略配额按 24 核开 ~22 workers —— 需求 22 核 vs 配额 4 ⇒ 单局墙钟 ≈5×
（p50 0.52→2.6s、p99 1.2→6s 越过 5s 硬顶）⇒ 成批超时 + 池回退放大（2026-09-25 的停摆形态）。
Colab 上加压的唯一正当旋钮是 `CFG.rollout_workers`（或 `NN_ROLLOUT_WORKERS_MAX=0` 关夹取），
判读看 p50 与总时长——配额饱和时加压只涨单局墙钟。

**回归**：`tests/common/test_platform_utils_cores.py`（新增 `cores_note` 三源出处用例）·
`tests/remote/{test_offline_eval_wiring,test_offline_eval_cloud,test_remote_iter,test_offline_notebook}.py`
（口径表 96→94 / 40→38 / 16→14 / 4→3；ipynb 公式文案）。

**门槛**：nn python gate 3600 pass/7 skip（ruff+mypy 干净）。

## §59 离线盘接活改「离线优先 + 抢占第一个在训在线课」：pin 不再拦（用户裁决，2026-10-03）

**触发（用户报障）**：x20-adv 三腿被手动设成 online（pin=1）后，Colab 离线云机
`GET /offline/tasks` 持续 `0 条`（`plan/auto-offline-handoff` 的 P0-3 判据：pin online ⇒
不进候选面 ⇒ 领不到）。用户裁决（逐字）：「offline 云机，不管什么时候上线接活，优先取当时
就绪的离线课程；如果没有离线课程但是有在线课程在训练，则抢占第一个在线课程，hub 将其改为
离线；领到的课程训练完成后，再次开启接活循环！」。

**修法**（hub 是判据唯一实现，云机只消费）：

- **pin 语义坍缩**（`hub/queue_offline.py::auto_eligible`）：候选 = 在课程表 ∧ 开课标记在，
  **不再看 pin**——pin 仍落盘/重启不丢，但不再拦离线盘；唯一 opt-out = 停课（删
  `training-enabled.txt`）。副产物：pin 的课缺包不再 404，改走
  `_claim_without_pack` → `begin_auto_handoff`（翻模式 + 触发控制台导包，与普通自动课同一条腿）。
- **清单行加两字段**（读面仍零副作用）：`seize` = 表内在训 ∧ 在线 ∧ 未跑满（completed 不进
  seize —— 二轮 P1-1 同理由；busy/无主**不**滤：云机抢 busy 行会拿 409 `busy`，比「空队列」
  更准）；`open_time` = 开课时间（T4 的 `training-enabled.txt` mtime SSOT，读不到 ⇒ `+inf`）。
- **云机两层选择**（`remote/offline_boot.py::resolve_courses`）：`claimable ∧ ¬seize` 整批优先
  （离线就绪，含无包自动课）；没有 ⇒ 从 `seize` 行按 `open_time` 升序（tie 课名）取**一门**。
  两路共用 `skip` / `served[sha]` 过滤。老 hub（无 `seize` 字段）⇒ 全行按离线算，退回旧口径
  逐字不变。
- **循环零新码**：claim 翻模式（`note_claim` / `begin_auto_handoff`）+ `_run_auto` 的 drain
  循环本就在 ⇒「跑完再次开启接活循环」= 顶端再 resolve；`_run_batch` 的中间态 blockers
  （busy/pending_export/completed/not_offline）不占 idle 预算的语义不动——顺带补上 plan §9
  P2-4（第二块盘拿到 busy 会等而不是按 idle 收工）。

**被否决**：① 云机按清单顺序取「第一门」（hub 排序带状态名次，`no_pack` 会顶到 `ready` 前）；
② completed 留给云机自己跳过（判据要解析 `state`/`reason` 文案 = 第二事实源）；③ busy 行滤出
seize（会把「别的盘在跑」误判成空队列、烧 idle 预算）；④ 由 hub 端定期翻模式（翻模式必须发生在
真的有盘领走它的那一刻——claim 是唯一触发点）。

**回归**：`tests/hub/test_auto_handoff.py`（pin 三例改写为 seize 语义：可见/可抢/claim 200 翻
offline 撤单 + `seize` 矩阵 + 停课=唯一 opt-out + 停课缺包仍 404）· `tests/common/
test_offline_task_queue.py`（清单 seize 标注 + 两层选择优先级/排序/served 顺延）· **端到端**
`e2e/test_auto_handoff_e2e.py` +2 例（离线优先只回离线课；全循环 seen == [离线, 在线1, 在线2]
且两门在线课被逐门翻 offline）。

**门槛**：nn python gate 3599 pass/7 skip（ruff+mypy 干净）· `bun run check` 2365 pass/0 fail
（注：本机编码 agent 的 shell 里裸 `bash` 会解析到 WSL shim ⇒ `node-upgrade` 真子进程用例假红，
PATH 前置 `C:\Program Files\Git\bin` 后全绿——环境假红，非回归）· dashboard typecheck + 1312
pass/0 fail + 三份 bundle `all bundles ok`。

## §58 离线任务包两个现场：半截 zip 被当成功 + 缺 kickstart ref 字节（2026-10-03，用户报障两连）

**触发**：Kaggle 上跑 x20-adv-hurt（自动派单）连续两次报障——① 任务包「就位」后炸
`BadZipFile`，重跑一次 cell 就好；② 修好后跑到 it1 的 PPO 装载失败（`blob?name=ref` 重试
耗尽）、产物收尾 failed。两个根因都在「离线任务包」这条链上，各自独立。

### ① 半截 zip 被当成功（引导期传输护栏的 EOF 长度盲区）

现场账（`wire:` 行）：声明 `Content-Length=4322911`（4.12 MiB），实际收 3670016 = **14×256KB**
处隧道干净 FIN，而护栏记的是 `attempts=1 rerolls=0`（= 成功）⇒ 半截 zip 落盘，直到
`offline_boot.read_pack_index` 才炸 `BadZipFile: File is not a zip file`（EOCD 随尾部被切走），
且它是**未捕获** ValueError ⇒ 整场多课程会话陪葬（后两门课未跑）。

机制：**`http.client` 对 `read(amt)` 的提前 EOF 故意不抛 IncompleteRead**（源码注释：为兼容）
⇒ 旧 `_read_body` 的 `if not block: return bytes(buf)` 只看 EOF、不看已收是否等于声明长度。

修法：两处孪生 `_read_body`（引导期 `remote/tailscale_boot.py`、worker `remote/http.py`）在
EOF 处比对「已收 vs Content-Length」，不够就按传输失败抛（引导期 `BootBodyError` → 同一次
fetch 内换连接重试；worker 侧 `TimeoutError`（带正文）→ `_get_with_retry` 退避重试）。
现场「重跑 cell 就好」从此被自动化成同一次 fetch 内的重试。

### ② 缺 kickstart ref 字节（离线任务包不带 ref 权重）

现场：发布 slim 把 ref 摘成内容寻址（manifest 只剩 `ref_sha`、`ref_weights_b64` 清空；实测
`ref_sha=33e6e518bb27…`，`blob.ref` 379114 B 就在 job 目录、sha 逐字相符），而
`export_bundle` 带 code/ts/init/opt/demo **唯独不带 ref**；离线段逐轮 manifest 由节点本地
合成（`plan_run._run_iteration` 的 `run_job("", "", …)`；hub 上没有这份 job）⇒ it1 的
`_resolve_blob` 未命中后向**空 base_url** 发 GET：`ValueError: unknown url type` ×3 重试耗尽。

修法与 demo 同规：`export_bundle` 带 `ref_weights.json`（进 `OPTIONAL_PARTS` + README +
`blob.ref` sha 对账），新增 `plan_handoff._seed_ref_blob_cache`——启动期把字节种子进
`blob_cache/<ref_sha>`（候选：产物目录 `ref_weights.json` → job 目录 `blob.ref`），缺件
**启动期响亮拒绝**且一轮都不跑（修法写进错误正文）；`plan_run` / `run_loop` 门面与分片表同步。

**运维口径**：已导出的旧包（如 `task-x20-adv-hurt.zip`）没有 ref 件 ⇒ 收紧后的启动期门会
**直接拒收**；x20-adv 三腿要上云机先在控制台**重新导出任务包**（job 目录的 `blob.ref` 还在，
重导即自动带上）。

**守卫**：`tests/remote/test_boot_wire_guard.py`（截断=失败 + 同 fetch 重试）·
`tests/remote/test_body_transfer_guard.py`（worker 侧孪生）· `tests/remote/test_bundle.py`
（export/import 带 ref + 启动期种子 + 缺件拒收「一轮都不跑」）· 分片表 18→19
（`_seed_ref_blob_cache`，`test_plan_run_split.py` / `test_plan_handoff_split.py`）。

## §57 切模式撤单：复用 `job_cancelled` 账本事件，只撤**没被领的**那批（plan/switch-mode-drops-jobs 的 T0，2026-10-03）

**触发**：`plan/auto-offline-handoff` 的 T0（唯一未落地项）。原始动机是 2026-09-25 用户报障
「x20-dodge-l1 离线跑到 it43，切成在线后云机仍在节点跑 rollout」——离线时期发布的整段 job 躺在
队列里被补做。价值口径（`switch-mode-drops-jobs` §4）：role/parked 两道闸已防住双跑，本项治的是
**别留垃圾**——切模式后那份 job 既领不到又一直躺着到人工清理。

**落点重定位（T0a 的实质结论）**：原 plan §3 改点 2 钉在 `remote/plan_run.py::run_plan_job`，但它
**今天零生产调用者**——`kind=run`（整段 job）2026-09-25 已双端退役（发布端
`trainer/loop_remote_job.py` 当场 `SystemExit`，worker 端 `remote/worker.py` 响亮 `ProtocolError`），
`tests/remote/test_plan_run_split.py` 有机器断言「worker 里不得再出现这个名字」。⇒ 「离线时期发布的
整段 job」这个场景今天不可能发生；**按原文落点做等于给死代码加功能**。

**修法：不新建机制，复用既有的 `job_cancelled` 账本事件。** 它的读面早就在
（`hub/store_ledger.py::claimable_job_ids` 把 `job_cancelled` 当终态剔除，写面此前只有训练侧的
`remote/hub_client.py::cancel_stale_jobs` 按 `it <= 当前` 清自己的滞后项）。新增
`_JobStore.cancel_unsettled_jobs()`：对 `claimable_job_ids()` 里**未被认领**的 job 追加
`job_cancelled` + `_drop_commitment_locked`（撕承诺 + bump epoch ⇒ 拿着作废前 epoch 来的认领被判
`demoted`）+ 进程内 `_cancelled` set（挡「拿作废前 peek 到的 jid 硬领」的秒级窗口）。**幂等**每
（判据就是可领池），**落盘**（重启后仍作废——读面从账本重算）。

**用户裁决（2026-10-03）**：① **「不管在算的，只管没领的」**——有活租约/在 `_computing` 的 job 不撤
（撤销在飞 job 属于轮边界强杀，本 plan 不做）；② **claim 自动翻 mode 也撤**（`begin_auto_handoff`
无包腿 / `note_claim` 有包腿），不只挂在人的开关上——与 `auto-offline-handoff` §4「与 T2 共用同一条
切模式链」对齐。

**接线与边界**：人的动作 = `POST /admin/courses?...&pin=1&drop_jobs=1`（`_admin_courses` 解析后透传
`set_mode_pinned(..., drop_jobs=True)`）；控制台只有那颗开关带它（`setCourseMode` →
`pushCourseMode(..., { dropJobs: true })`）。**开课 / 停课 / 回灌走的 `pushCourseMode` 一律不带** ⇒
「停课队列与账本一个字不动」的既有契约（`course-lifecycle.ts`）逐字不变。撤单失败不回滚 mode（那会做成
「切了但没切」），只响亮记一笔，残留由可领池按账本重算兜。

**回归**：`nn-training/tests/hub/test_auto_handoff.py` +4 例（撤未认领 / 在飞不撤 / 不带参数则队列不动 /
claim 自动翻模式也撤 / 作废两道闸）+ `dashboard/tests/course-mode.test.ts` +1 例（开关带 `drop_jobs=1`、
`pushCourseMode` 不带）。

## §56 自动离线交接：claim 即接管 · 一拖一闸 · 派发状态落盘（plan/auto-offline-handoff，2026-10-03）

**触发**：Kaggle TPU 排队数小时，开课时无法预判「该不该离线」。用户口径（U1-U6）：开课不再指定
离线/在线；**当且仅当**一块离线盘真的领走某门课时，hub 才把那门课切成离线并停止向在线云机派发；
TPU 一次只 drain 一门，其余照常在线推进；掉线就一直等待；notebook 不再填课程名（按开课时间派）；
`eval_on_cloud` 默认 true；跑完停在最新 it、等人手工停课。

**触发点是 claim，不是「盘上线」**：`/offline/task-pack` 有 mode 闸（`hub/offline.py`）—— hub 翻 mode
之前云机连包都拿不到；而判据不能用 `recent_n`（跑长段期间不再报名，900s 后归零），只能用**这门课有
没有活的租约** ⇒ 翻转与租约写在同一个临界区（`claim_offline` / `begin_auto_handoff`）。

**P0-1 无包死锁**：自动课的候选是**正在在线跑的课** ⇒ 它没有包（包是切离线那一刻才导的），而旧 claim
先查包（404）⇒ 没人 claim ⇒ 触发链永不启动。修法：① 清单对未 pin 的在训课允许无包（`claimable`
+ `auto_handoff`）；② claim 遇缺包 = 翻 mode + 请控制台导包（`trigger_auto_handoff` →
`POST /api/autoOfflineHandoff`）+ 409 指路（`pending_export`，带节流/上界/`give_up`）；③ 云机侧
`claim_course` 返回值升级为 `(token, reason)`，中间态（`busy`/`pending_export`/`completed`/
`not_offline`）**本拍不跑**、**不消耗 idle 预算**、到上界就本会话放弃该课。

**P0-2 一拖一**（U2 必须是 hub 侧不变量，云机不可信）：`_busy_locked` 两条腿 —— 别的课有活租约；
或别的课在交接窗口（已翻 offline、包未出现、窗内）。`release` 后闸自动解除。

**P0-3 三态意图表**：控制台 `courseModes` 加 `unset`（键不存在等价）；开课未显式选模式**不推、不落
意图**（否则回灌会把自动翻的离线推回 online）；人的一次开关 = `pin=1`（该课归人管，离线盘永不自取）；
「交还自动」= `unsetCourseMode`（`mode=online&pin=0` + 删意图）；hub 启动按盘上
`offline-dispatch.json` 恢复 mode/pin（**§3.8 数据损坏防线**：重启回启动参数会把正在 TPU 上跑的课
解封队列，在线云机把它的 job 领走 = 同一份活两处跑）。

**T8 停摆告警面**：`/admin/offline` 增 `stalled`（`running` 无进度 / 已翻 offline 无人跑），文案点名
三条出路（TPU 重连 / 手工导入结果包 / 手工切回在线）——自动化的固有代价必须显式付。

**回归**：`nn-training/tests/hub/test_auto_handoff.py` 24 例（纯判据 / 清单 / claim 各态 / 重启恢复 /
pin / busy 闸 / waiting / completed / 排序 / stalled / T6 段末摘要链）+ `tests/common/test_offline_task_queue.py`
云机侧新用例 + `dashboard/tests/course-mode.test.ts` 三态与 pin/unset/auto 分工。

**T6 完成态链（2026-10-03 补落地）**：`end_it_reached` 由云机在 `POST /offline/result` 自报
（`plan_run._end_it_reached`：只有 `complete`/`noop` ∧ `it_end >= plan.end_it`；`max_iters` 截断不算）→
hub 字段白名单 + 联动 `note_offline_completed`（该包记 `completed` ⇒ 不可再领，重导包 sha 变自动解封）→
`/admin/offline.results[课][run_id]` 按 run 带出 → 控制台在**导入那一步**按「run_id 对齐 ∧
`end_it_reached` ∧ 末轮号一致」转交 python **第二趟** `deliver_zip --end-it-reached --run-id …`
（不重新解包）→ `worker.events.write_run_complete` 落账 → 现有灰横幅读面直接亮。**半段导入不亮横幅**
（末轮号对不上就不转交）；`run_complete` 的写者仍是 python（TS 只传判决，`server-api-task-bundle` 有守卫）。
已知时序代价（如实记）：横幅出现在「产物被导入」那一刻，不是「云机跑完」那一刻。

**T3/T8 的面板面（2026-10-03 补落地）**：课程矩阵 / 课程管理离线行给「交还自动池」钮
（`unsetCourseMode` = `pin=0` + 删意图，与「切换成在线」的 `pin=1` 永久固定**分开表述**）；告警坞渲染
`/admin/offline.stalled`（`pending-export` 红 / `running-stale` 橙，文案点名三条出路并自带「交还自动池」
动作）——hub 不可达/旧版时 `null`（不可知 ≠ 没停，一条都不画）。

**T0 落地（2026-10-03 补）**：撤单 → **§57**（复用 `job_cancelled` 账本事件；原落点 `run_plan_job`
经 T0a 核验已无生产调用者 ⇒ 落点重定位，非按原文实现）。

**端到端 e2e（2026-10-03 补）**：`nn-training/e2e/test_auto_handoff_e2e.py` 5 例 —— 真 hub 子进程 +
真 HTTP + 真云机 `claim_course` + **假控制台**（只记 `POST /api/autoOfflineHandoff`，不起 TS）：
① 全链（在训在线**无包**课 → 清单 `auto_handoff` → claim 409 `pending_export` + 真触发控制台 +
mode 翻 + `offline-dispatch.json` 落盘 → 放包 → claim 200 → 段末摘要跑满 → `/admin/offline.results`
按 run_id 带出 + 清单 `completed` 不可再领 → 重导包 sha 变解封）；② U2 一拖一（第二门 409 `busy`
且 **mode 仍 online**）；③ T8 `stalled`（阈值经 env 调到秒级）；④ T0 撤单（`&drop_jobs=1` 清零
`pending_n`；不带则队列一字不动）；⑤ 云机腿 `claim_course` 中间态回 reason 码（调用方据此本拍不跑）。

## §55 承接面归属事件：`job_result_accepted` / `job_rejected` + 结果 POST 带 `X-Worker-Id`（plan/worker-contribution-view W2，2026-10-02）

**触发**：贡献度面板要回答「哪个云端 worker 完成/白算了几个 PPO job」，而今天这个数字在任何账本里
都不存在：`job_completed` 由**训练侧**写（`remote/hub_client.py::mark_job_completed`，字段只有
`{event, job_id, ts}`），身份只存在于 **hub 承接结果那一刻**。⚠ `hub/store_leases.py::mark_completed`
是**生产路径零调用者**的死代码——它不是 `job_completed` 的写手，不能改它。

**契约（扩事件、不新建账本）**：`remote/push_dispatch.py::accept_result`（云机直连 POST 与 hub 代发取回
**两条腿共用**）在承接成功/409 时落一条归属事件，写点唯一 `_append_attribution`：

| 时机 | 事件 | 字段 |
|---|---|---|
| `store_result` 成功（200） | `job_result_accepted` | `{event, job_id, worker, ts}` |
| `store_result` 失败（409，含 push 腿输家） | `job_rejected` | `+ reason="result already stored (duplicate write-back)"` |
| `hub/result.py::_post_result` 早退（结果已存在，不经过 `accept_result`） | `job_rejected` | `+ reason="result already stored (race loser / duplicate)"` |

* **身份** = 显式传入 ∪ `hub.lease_worker(jid)`（push 腿自然落 `push:<id>`，与认领/租约同字）；
  旧 worker 不带身份 ⇒ `worker=""`（匿名），**不编身份**。
* **落点**：`hub.append_ledger(jid, body)` ⇒ hub `_JobStore.jsonl_path` = `tmp/<课>/training_log.jsonl`
  ——与训练侧 `job_completed` **同一份课程账本**、按 `job_id` join，不新建账本（plan N4）。
* **三条 409 路径全部接账**（计划 E1）：① `_post_result` 早退；② `accept_result` 首写锁定失败；
  ③ push 腿输家（走 ② 覆盖）。面板「晚到·白算」= `job_rejected` 计数（机时已花、无产出）。

**身份通道**：`remote/job_lifecycle.py::post_result` 的结果 POST 补 `X-Worker-Id: worker_tag()`
（`WORKER_ID_HEADER`，`common/protocol.py:290`）——与 claim/peek 同一身份，零签名变更。没有它，
晚到者的 409 永远归不到人。

**读侧**（dashboard `server/contribution.ts`）：逐课账本**只读尾部** 4000 行；`job_completed` 按 `job_id`
join `job_result_accepted` 取 worker；`job_rejected` 单列。**不裁剪账本**（保留期 = plan §9-P3 开放问题）。
★ **2026-10-12 第三条腿**：自主盘（offline leg）领整段任务包、**不走 job 队列** ⇒ 它跑完的轮在账本里是
`offline_artifact`（没有 `job_id`，hub 落盘时带 `worker`=claim 身份与 `worker_name`=可读名 `kaggle-o`）——
收下它的读面改动与口径（1 条 = 1 个 job 等价单位）→ `docs/nn/console.md §37`（本节是 2026-10-02 的现场记录，
不就地重写）。

**回归**：`nn-training/tests/hub/test_worker_attribution.py` 5 例（承接带「那一刻」身份 / 早退 409 带身份 /
`store_result` 失败带身份 / push 腿 `push:` 前缀 / `post_result` 请求头），走真 HTTP hub 面；
定向扩跑 hub 目录 + 6 个 remote 文件 **207 pass**。

## §54 hub 观测面补龄与预取窗口：inflight 行的 `claimed_ago` / `computing_ago` + 顶层 `peeked_courses`（plan/course-pill-precision §4.1，2026-10-02）

**触发**：h4-aim-c0 的首个 job 被一个误启的持有者「有心跳地」按住 **27 分钟**（it1 的
`job_pending → job_completed` = 1623s，而真 GRAD 只有 33.7s；对照同配置的 h4-aim-k10/k25 是
2.7/3.3 分钟）。三道既有防线**结构上**都判不出这一类：孤儿早收要「零心跳」（§52）、毒包熔断要
「租约过期」（有心跳就一直续租）、`detectPpoQueueStall` 看 `job_pending → job_completed` 的缺口
（有 `claimed` 标记 + 活租约 = 被当成「已在跑」）。根因不在调度而在**观测面没有「多久了」**：
`/admin/queue` 的在飞行此前只有 `job_id` / `worker` / `heartbeat_ago`。

**改动（全部是观测面加法；不参与任何派发判据）**

* `hub/queue_observe.py::queue_state` 的每条 inflight 行新增 `claimed_ago` / `computing_ago`
  （`now - _claimed[jid]["at"]` / `now - _computing[jid]["at"]`，同一把 `st._lock` 下的一致读，
  **零新状态**——两个 dict 早就有）；缺失/坏值 ⇒ `None`（**不编 0**：编 0 会把按住 27 分钟的
  现场显示成「刚刚认领」）。
* `queue_state` 顶层新增 `peeked_courses`：最近 `PEEKED_WINDOW_SEC=60s` 内被 `peek_jobs`
  **返回过候选**的课程集。写入点唯独 `queue_claims.py::peek_jobs`（`self._peeked[course]=now`）；
  旧路径 `claim_next` **不写**（它不是预取，写了「排队·无人取」就永远点不亮）。窗口 60s 取
  worker 预取节拍 `PREFETCH_ROUND_SEC=5s` 的 12 拍：窗口外 = 同一批 worker 的轮转扫不到它
  （结构性饿死，有效窗口 = `min(prefetch_depth, 开课数)`，见 plan/transfer-residual §1.5）。
  `_peeked` 与 `active_worker_count()` 同一生命周期（volatile：窗口本来就是过程量，重启即清）。
* 每课块的 `halt` 本就已序列化（`halt_of(course)`）——本刀只是让控制台读侧把它接上
  （消费面见 `docs/nn/console.md` §22），wire 形状未动。

**红线**：新字段只能被 `/admin/queue` 读；**不得**被 `_claim_locked` / `claimable_job_ids` /
`_job_priority_locked` 引用（否则就是把展示需求烧进调度语义）。`remote/prefetch.py` 的
「软持有 = 无租约、无副作用」不变量一字未动。

**兼容**：旧 hub 缺三字段 ⇒ 控制台逐字段退化（无龄不升级、窗口不可知显示「排队中」），不编状态。

**回归**：`tests/hub/test_queue_observe_pill.py`（假钟：`claimed_ago`/`computing_ago` 各自为政 +
缺 `POST /start` ⇒ `None`；窗口内/外自动滚动；`claim_next` 不算预取）+ `tests/hub/test_hub_queue_split.py`
（既有形状断言补字段）。mypy 抓过一次真错（`QueueClaimsMixin` 未声明 `_now`，已补声明）。

## §53 传输残余税清算：条件让路 + 按传输累计上限 + 观测补面（plan/transfer-residual，2026-10-02）

**触发**（用户 2026-10-02）：「检查云机 worker prefetch job 机制，在多课程单 worker 并行训练的场景下，
寻找能进一步压缩传输时间或将其隐藏到 ppo 墙钟后的可能。」查证结论分两层：**「隐藏」已经做到**——稳态
（热缓存）`wall ≈ 58s` 里 `ppo=51.2s`、`in ≈ 2.7s`（4.7%）、`out` 全 overlap，算术余量
`(2×payload + result)/线速 ≈ 5.5s < ppo` ⇒ **≈9×**，不新增任何隐藏机制；**残余在别处**——控制面
**让路税**（主项）+ 预取在多 worker 抢同一 hub 下 ROI≈0 + 六个观测缺口。

### 现场账（L2，真机双 worker 抢活；job A `fbe5cd1c66ed340f`）

```
wire payload=1.62MB/2.6s(635KB/s) blob:opt=0.57MB/4.3s(136KB/s) blob:ref=0.36MB/4.2s(89KB/s)
     result=0.64MB/2.7s(240KB/s) code=cache-hit blob:init=cache-hit
     wait=4.0s/yield=14/p0_p95=1019ms ppo=51.2s 合计=3.19MB/13.8s(237KB/s)
     phases in=11.0s out=2.7s ppo=51.2s other=11.0s wall=73.2s overlap=2.7s
```

| 段 | 秒 | 其中让路 | 占比 |
|---|---|---|---|
| `payload`（P1 关键） | 2.6 | 1.0 | 38% |
| `blob:opt`（P1 关键） | 4.3 | 2.0 | 47% |
| `blob:ref`（P1 关键） | 4.2 | 2.5 | 60% |
| 预取（P2） | 4.5 | 1.5 | 33% |
| **总账** | **18.3** | **7.0** | **38%**（关键路径 **5.5s** = wall 的 7.5%） |

**两本账互证**：`yield=14` × `BULK_YIELD_STEP_SEC=0.5` = 7.0s = 五条「让路合计」行之和
（1.0+2.0+0.5+1.0+2.5）——不是估计。

**机制链**：`_request` 以 `with _BULK.control(label=path)` 包住**整个**控制请求（含读响应体）；
`_read_body` 每 256KB 分片调 `pace()` → `pause_if_needed()` ⇒ 控制面在途时**每分片都停**；
旧上界只是**单次调用** `PAUSE_BUDGET_SEC=5s`，**一条传输没有累计上界**。触发源 = 取消环每
`JOB_CANCEL_POLL_SEC=1.5s` 一个 status（在途 ~1.0s ⇒ 占空比 ~67%）+ 预取 peek，合计 ~80%。

### 落地（W0–W3）

| 件 | 语义 | 锚 |
|---|---|---|
| S1 条件让路 | 只有「**最老的在途控制请求**已等 ≥ `YIELD_AFTER_SEC_DEFAULT=1.0s`」才让；年轻请求不让（大概率 T 内自完成） | `bulk_sched.py::oldest_control_age` / `pause_if_needed` 开头 |
| S2 按传输上限 | 一条传输（一个 `slot()`）累计让路 ≤ `yield_total_budget_sec`（auto=5.0）；与单次预算取较小者 | `pause_if_needed` 的 `room`（用 `_yield_cur` 本 slot 账） |
| S5 装配/逃生口 | `--bulk-yield {auto,always,never}`（缺省 auto）：auto=(1.0, 5.0)、always=(0.0, None) **逐字回旧语义**、never=(inf, None)；启动打一行 `bulk 让路策略：mode=… after=…s total<=…s` | `worker.py::main` / `worker_loop` |
| S3a label | 排队/让路行带优先级：`bulk payload/P1: 排队 …`（P1 关键 vs P2 预取**文本可判**） | `http.py::_get_with_retry` 的 `label` |
| S3b `p0_p50` | wire 行补 `p0_p50=`（`stats()` 早有字段）——**S1 阈值 T 的定标输入** | `wire.py::_wire_flush` |
| S3c 快照 | `_wire_start(jid)` 重取 `sched0`（只治「同 jid 重领」的陈旧快照；预取 `wait=0` 的真正修复是 S3d） | `wire.py::_wire_start` |
| S3d 归属 | `slot()` 把本次排队挂 token（`take_wait`），`_get_with_retry` 与 `post_result` **两处**各自 `_wire_note_wait(jid,…)`；`wait=` 改读归属和；`stats()["queue_wait_sec"]` 保留对账 | `bulk_sched.py` / `http.py` / `job_lifecycle.py` |
| S3e 命中入账 | payload 预取命中在 `run_one_round` 的 `pf_store.take(jid)` 命中处 `_wire_hit(jid,"payload","prefetch")`（**不是** `_ensure_payload`——push 腿共用会误标） | `job_round.py` |
| ~~S3f 命中率~~ | **已退役（2026-10-06，用户指令「删除云机 worker 刷屏 log」）**：`prefetch: held=… hits=… misses=…` 摘要行删除——预取常态是 0 命中 / 0 下载（现场 `held=0 hits=0 misses=61 本轮下载=0.00MB`）⇒ 每轮一行零信息增量。命中账改由 **S3e** 的 `payload=prefetch-hit` 落在该 job 的 wire 行；字节账仍由预取的 wire 传输行覆盖 | `job_round.py::_flush_prefetch_round`（只剩 wire 传输行） |
| W0 读方 | `tools/wire_report.py` 新增 `DISPATCH_RE` + 聚合（wait p50/p90/max、yield 合计、`p0_p50`/`p0_p95` max；`p0_p50` 可选，**旧日志照样聚合**） | `tools/wire_report.py` |
| G8 注释 | `hub/queue_claims.py` 的「深度 3 靠多轮 peek 填满」改为「每课程至多一个候选（`ids[0]`）+ 游标只读 ⇒ 有效窗口 = `min(depth, 开课数)`」 | `hub/queue_claims.py` |

★ **库层缺省必须保持老语义**：新策略一律由 worker 显式装配，`configure_yield()` **返回旧策略**，
`worker_loop` 在 `finally` 还原。`_BULK` 是进程单例（`remote/wire.py`）——不还原时，同一 pytest 进程里
后续用例（`test_control_plane_bypass.py` 的 bulk 只传 ~0.1s，age 到不了 1.0s）会**确定性变红**；
这是装配的硬要求，不是卫生。

**预取重定位（W3，只登记判据不改默认）**：L2 曾 3.22MB 白传 / 0 命中（`peek` 只看每课队首、租约随时被
别家 claim、每轮 payload 新打包 ⇒ 跨轮无复用面）。判据从此可读：每轮摘要 + 命中入账。**预注册门槛**：
① 单会话 `hits/misses < 1:3` 且白传 ≥3MB ⇒ 默认 `--prefetch-depth 0`（保留机制）；② `--bulk-yield never`
臂下 `p0_p95`/`p0_max` 劣化 <2× ⇒ 把 auto 的 total 收到 0（等价 never）。其余候选（blob 预取 / Range
续传 / payload 缓存 / peek 窗口 / idle 期预取）门槛见 `plan/transfer-residual.plan.md` §8。

**不做**（防走错方向）：下调重抽阈值（`_reroll_decision` 已用**净值** `墙钟 − Σ让路` 正确归因）；
下调取消环频率（用户口径，被用例钉 `<=2.0`）；第二 bulk 通道（硬不变量）；Range 续传
（L2 无 `preempt=` 行，门槛未触发）。

**回归**（新 19 例 + 1 例加断言）：`test_bulk_sched.py`（`test_oldest_control_age_tracks_the_oldest_inflight` /
`test_no_yield_while_control_is_young` / `test_yield_once_control_has_waited_past_the_threshold` /
`test_always_mode_keeps_the_old_semantics` / `test_never_mode_never_yields` /
`test_auto_mode_mapping_matches_the_plan` / `test_yield_total_is_capped_per_transfer` /
`test_queue_wait_is_attached_to_its_own_token`；`test_wire_line_reports_scheduler_accounting` 加 `p0_p50=` 断言）·
`test_control_plane_bypass.py::test_control_plane_stays_fast_under_conditional_yield`（真 HTTP 正护栏）·
`test_wire_report.py`（dispatch 解析 / 旧日志 / 预取行 / `p0_p50` 可选四例）· `test_wire_reroll.py`
（`test_queue_log_label_carries_the_priority` / `test_queue_wait_is_attributed_by_jid`）·
`test_soft_hold_prefetch.py`（还原 / 每轮摘要 / stats 生产读者 / `payload=prefetch-hit`）。

---

## §52 孤儿租约早收：claim 后零心跳超宽限即回池（2026-10-01，DECISIONS §2026-10-01-goalnn-lease-orphan-reap）

**事故形状**（2026-09-28，bc-human-retrial job `460b637b`）：认领是**单程**——hub 侧
`store_leases._claim_locked` 在 claim POST 到达时就把 owner+expiry+`last_heartbeat` 三件套设好，
而 `lease_token` 装在响应 body 里；客户端读超时（`remote/job_lifecycle.claim_job`，`timeout=30s`）
⇒ 「hub 有主、世上无人持有 token」。还租（`release`/`abandon`）与心跳都要 token，于是这份 job
在 peek 里**隐身整整一个 `CLAIM_TTL_SEC=300`**（16:09:39 → 16:14:12），V100 干烧 5 分钟。

**新规则（唯一一条）**：租约若**自 claim 起一次成功心跳都没有**且 `now - claimed_at > ORPHAN_GRACE_SEC`
⇒ 判为孤儿，走**同一条** `_collect_expired_locked` 回收路径回池，并记账本事件
`lease-orphan-reaped {job_id, worker, silent_sec, reclaims, ts}`（hub 的账本 = `tmp/<课>/training_log.jsonl`，
与控制台日志页同一份文件 ⇒ 不另开端点）。`ORPHAN_GRACE_SEC = 180`（`HEARTBEAT_SEC=60` × 3；**纯 hub 侧定值**，不进 `common/protocol.py`
——协议面一个字不改，云机旧码照跑）。

**判据只能长在既有事实上**：store 里唯一会写租约活动的信号是 `heartbeat()`；`/start` 只打
`computing_at`、`/ready` 只 `set_ready`、`/result` 只做 token 校验，hub **看不到下载进度**
（blob GET 不记任何租约活动，POST 面就是那 10 个）。所以「零 /start / 零下载进度」不能进判据
（那样得给四个端点各加一个写点）。「零心跳」的直接编码 = `_last_heartbeat` 不晚于 `_claimed[jid]["at"]`
（领取时同值、心跳时刷新）⇒ **零新状态**，且正是控制台 `last_heartbeat_ago` 读的那个字段。

**范围（三条边界）**：① **push 腿豁免**——hub 进程内的 `PushDispatcher` 代持租约，只在
`_await_result` 里续租，**上传段零心跳是它的正常形状**（判它孤儿 = 同一份活两处跑 + 回传 403
丢结果）；判别据 = 持有人身份前缀 `common.protocol.PUSH_WORKER_PREFIX`（与 `push_worker_id_of`
同住协议层）。② **离线腿不适用**：`/offline/lease` 是另一套（小时级 TTL，不经 `_JobStore._leases`）。
③ **手工认领（无 worker_id）适用**：它同样不可能有心跳。

**实现形状（★ 判据必须唯一）**：`_lease_state(job_id, now)` 返回四态 `LEASE_NONE / LEASE_ALIVE /
LEASE_EXPIRED / LEASE_ORPHAN`（+ `_lease_held` 供拿不到常量的兄弟混入取布尔）；**四处同源**使用：
`store_ledger.claimable_job_ids` 的池过滤、`_claim_locked` 的 `recovering`、`lease_worker`、`inflight`。
只在池过滤里加判据会做出「池里看得见、claim 说 `held`」——比隐身更难查的形状；回收点仍只有
`_collect_expired_locked`（stale 记录 + 毒包计数 + `_drop_commitment_locked`，**不许**用 `release()`：
它不动 `_claimed`，那份 job 会被 highest 唯一性闸永久挡在门外）。**无后台 tick**：沿用「谁先看谁
回收」⇒ 事件时刻 = 第一次有人看的时刻（工人空转轮询 / 控制台 `/admin/queue` 秒级触发），
`silent_sec` 记的是「被看见时的静默秒数」，可能 ≫ 180。

**代价（误杀长什么样）**：活 worker 被判孤儿 = 一次 reclaim（`_reclaims+1`，三度达
`FREEZE_AFTER_RECLAIMS=3` 冻成毒包）+ 进 `_stale_holders`（避让链在 ≥2 活跃 worker 时拒它重领，
`may_avoid_stale_holder`）+ 结果回传 403 被丢（`remote/result_upload._call` 吞成一行 ★ 日志）+
同一份活两处跑。窄判据下这只剩一种窗口：**已收到 token 却在心跳线程起来之前死掉/卡住**
（`remote/job_round.run_round` 在下载之前就起心跳线程）——实践上等于真孤儿。

**回归**：`nn-training/tests/hub/test_hub_leases.py` —— `test_claim_silence_past_grace_reaps_and_logs`
（179s 仍租住 / 181s 回池 **且领得到** + 事件字段）· `test_heartbeat_once_never_reaped`
（一次心跳关掉孤儿规则；跨 TTL 走**既有过期路径**、全程无事件）· `test_push_lease_is_never_orphan_reaped` ·
`test_backup_never_reaped`；既有 `test_claim_excludes_from_pool_until_expiry` 随语义改动补一次心跳
（它测 TTL，不测孤儿）。拆分守卫的方法计数随 +2 更新（`tests/hub/test_hub_job_store_split.py`）。

---

## §51 plan §8 三条开放问题的处置 + 段账口径修正（2026-09-25）

`plan/bulk-p2-preempt-fix.plan.md` §8 留了三条「需用户另裁」的开放问题。逐条查实后的处置如下
（三条都**不动码**，但其中一条的前提被现场数字本身推翻，另两条转成「有触发条件的待裁」）：

| # | 问题 | 处置 | 判据 / 触发条件 |
|---|---|---|---|
| 1 | `post_result` 因 `stream=False` 不进 `_read_body` ⇒ 回传期间不让路，可能是 `p0_p95` 的另一半来源 | **不做（前提不成立）** | ① 上传本身不吃带宽：现场 `result=0.63MB/18-19s` ≈ 34 KB/s，而同一链路的 payload 下载能到 300 KB/s+（预取单跑 324 KB/s）⇒ 远未吃满；② P0 **从不进 bulk 队列**（红线 #1，独立 socket），让路与否只影响带宽竞争，而带宽竞争已由让路覆盖；③ 那 18-19s 的主体是**排队**（同段日志 `排队 17.6s 才拿到单通道`）—— 那是本轮已修的缺陷；④ 真要给回传接让路，`pace` **做不到**：POST 的大 body 是 `urlopen` 写请求体时发生的，而 `pace` 只在读**响应**时被调（回传的响应是几十字节 JSON）⇒ 得改成「`data` 传 file-like + `read(n)` 里 pace」的分块上传，属新传输改造 |
| 2 | 取消环 1.5s 是否降频 | **保持 1.5s** | `JOB_CANCEL_POLL_SEC` 是记录在案的**用户口径**（`protocol.py:151`「1–2s 是用户口径」）且被 `tests/hub/test_priority_schedule.py:696` 钉住（`<= 2.0`）⇒ 降频是改用户口径，不由 agent 单方面决定。且**判据上也不需要**：取消点在 **epoch 边界**（<20s 是硬需求，interval 只占其中一小段）；本轮修复后 P2 不再怕它，唯一残余影响是「控制面在途时 P2 开不了工」—— 1.5s 的间隙足够开工（P2 一旦开工就不会被控制面打断） |
| 3 | 抢占不做 Range 续传 ⇒ 每次被 P1 打断的半截是纯浪费 | **先量后裁（已预注册门槛）** | 本轮已把作废字节入账（§50：wire 行 `preempt=N(wasted X.XXMB)`），真机跑 ≥3 个 job 即可读出真实浪费。**立项门槛**：单会话 Σwasted ≥ 一份 payload（≈3.4MB）或单次预取作废 ≥2MB ⇒ 立项做双端 Range（hub 解析 `Range` + 206/`Content-Range`；worker `_get_with_retry` 保半截 + `resume_from` 重放）；否则不做 |

**顺带修正（查证 §8.1 时发现的度量 bug）**：段账的秒数是从**进槽前**起算的
（`_get_with_retry` 的 `t_req` / `post_result` 的 `t_a`），于是它**含排队** —— 而 hub 侧
`响应发送完成 … in X s`（`hub_server._bytes` 的 `t0` 在写完响应头之后）只量发送窗 ⇒ 两侧同段
**不可比**（`tools/wire_report.py` 文档里「与 hub 侧同段对账即可本地化慢腿」的前提被破坏；现场
`payload=…/321.8s` 里含 `排队 17.6s`）。改法：段账改用「进槽之后」的墙钟（`t_xfer`），排队归调度账
（`wait=` / `排队 … 才拿到单通道`）；`_note_rate`（会话最好速率）**仍按含排队的墙钟**（保守侧，
不抬高 `_min_rate` —— 与 §50 的口径一致）。判据：`tests/remote/test_wire_reroll.py::test_segment_seconds_exclude_the_queue_wait` /
`::test_result_segment_seconds_exclude_the_queue_wait`（改前红：段秒数 = 0.3s 的排队）。


---

## §50 抢占权专属 P1：控制面只让路，P2 补齐开工门禁（plan/bulk-p2-preempt-fix，2026-09-25）

**现场（2026-09-24 23:09–23:20，x20-dodge-l1 / x20-dodge-l3 双课程 + 单云 worker）**

| 现象 | 现场证据 |
|---|---|
| 预取**零命中**，每次很快被挤走 | `prefetch 43ba76c6: …被高优 bulk 挤走 —— 立即重排（1/3）（2/3）…重试次数用完` |
| 同一份 job 的 claim 后重下 17.9s（预取刚跑到 99%） | `23:14:41 …用完` → `23:14:44 job e0554c21 claimed` → `payload=下载 3678580 bytes / 23.7s` |
| P1 等单通道最久 17.6s | `bulk payload: 排队 17.6s 才拿到单通道`（另有 16.8s / 12.7s） |
| 每个下载都 `reroll=1(wasted 0.25MB)` | 所有 job 的 wire 行，**含关键下载** |
| 预取花了多少带宽看不见 | `job prefetch: wire reroll=1(wasted 0.25MB) … 合计=0.00MB/0.0s` |
| **反证**：job 间隙（取消环已停）那次一口气跑到 99% | `23:14:35→23:14:41 0.5MB→3.50MB/3.51MB（324 KB/s）` |

**四条根因**

① **控制面无条件抢占 P2（主因）**：`bulk_sched.py::control()` 里 `if self._holding:
self._preempt_at = self._holding`。而 job 期间常驻的取消环（`worker.py::start_cancel_watcher`，
def `:814` / job 内在 `:3470` 起；周期 `JOB_CANCEL_POLL_SEC=1.5`，`protocol.py:151`）**每 1.5s** 打一个
`/jobs/{id}/status`，`control_path()` 判为控制面 ⇒ 每 1.5s 写一次抢占标记。P2 每读完一个
`BODY_CHUNK`=256KB（约 0.85s @300KB/s）查一次 ⇒ 每次最多搬 0.25–0.5MB，3 次 attempt 上限约
1.5MB **< 3.4MB payload** ⇒ **数学上必然失败**。
② **P2 在高优等待时照样能抢到槽位**：`slot()` 的 docstring 承诺「计数『有控制面在等』⇒ P2 不再新
开工」，但 `_control_waiting` **只写不读**（全仓零读点）——没实现；被挤走后 `_get_with_retry`
**不退避立刻重排** ⇒ P2 反复回抢 ⇒ P1 排队 17.6s。
③ **让路时间污染首块速率探针**：`_read_body` 先 `pace()`（控制面在途时可停满 `PAUSE_BUDGET_SEC=5s`）
才读第一块，`_reroll_decision` 用含暂停的 `elapsed` 算速率 ⇒ 256KB/5s ≈ 51KB/s，恒低于
`WIRE_MIN_RATE=80KB/s`。算术自证：`让路合计 2.5s` 紧接着 `实测 64 KB/s`（=262144B/4.0s）；
45 KB/s 那次正好停满 5s 预算。
④ **抢占作废的字节不入账**：只有重抽作废走 `_wire_note_reroll`，被挤走的半截（现场 3.50MB/99%）
计 0 ⇒ `合计=0.00MB`，预取真实成本在账上完全看不见。

**改后语义**

| 到达者 | 能否打断 P2 | 机制 |
|---|---|---|
| **P0 控制面** | ❌ **否** | 只让路（`pace()` → `pause_if_needed`，预算 ≤5s/次）；它本来就有独立 socket，不排队 |
| **P1 bulk**（`post_result` / 开算前关键下载） | ✅ **是** | `slot()` 写 `_preempt_at` ⇒ P2 下一分片间隙抛 `BulkPreemptError`（**唯一**抢占来源） |
| P2 自己 | — | 拿不到槽位就在 `_released` 上等 |

P2 取得槽位的判据 = `inflight == 0 ∧ p1_waiting == 0 ∧ control_waiting == 0`（口径是**此刻**有 P1 /
控制面在途，不是「最近」——取消环每 1.5s 一个是常态，要求「最近无控制面」= P2 永远开不了工）。
被挤走**不消耗** `attempts`（独立预算 `WIRE_PREEMPT_MAX=6`；上限用完**仍抛 `BulkPreemptError`**）；
速率判据用**净值** `elapsed = 墙钟 − Σ让路`（`total_timeout` 与进度行仍按墙钟）；被挤走的字节进
wire 账（`preempt=N(wasted X.XXMB)`，仅 N>0 打印）。

**落地（判据看函数名）**：`remote/bulk_sched.py`（`control()` 去掉抢占写；`slot()` 加 `_p1_waiting`
+ P2 门禁；`pace()` 返回让路秒数；`BulkPreemptError(bytes_read=…)`；`stats()` 增
`p1_waiting`/`control_waiting`）· `remote/worker.py`（`_bulk_pace` 透传返回值；`_read_body` 累加让路、
净值喂判据、把已收字节挂上异常；`_get_with_retry` 改**外层 while + 内层 for**：抢占走独立预算且
不消耗 `attempts`；`_wire_note_preempt` + wire 行 `preempt=`）。

**门禁**：`tests/remote/test_bulk_sched.py`（+3 条与 1 条改写：`test_p2_not_preempted_by_control_yields_only` /
`test_p1_waiting_blocks_p2` / `test_control_waiting_blocks_p2` / `test_p1_is_not_gated_by_p1_waiting`）·
`tests/remote/test_wire_reroll.py`（+7：净值探针 / 净值不放宽墙钟超时 / `bytes_read` 入账 / 真慢仍重抽 /
抢占独立预算三条）· `tests/remote/test_soft_hold_prefetch.py`（+1 现场回归：取消环在跑时预取能传完并入库，
`preempted == 0`）。**改前必红**：把新用例拿到 HEAD 的旧代码上跑 ⇒ 12 条红（`plan/bulk-p2-preempt-fix.plan.md` §11）。

**真机复核（用户操作，未取）**：合入后重拉云 worker，同一双课程场景跑 ≥3 个 job — 预取 ≥1 次
`命中（…零下载开算）`；关键下载排队 ≤5s（现状峰值 17.6s）；`reroll=` 只在真坏签时出现；
`preempt=N(wasted …)` 与日志里的「挤走」行数对得上；`p0_p95` ≤6s（**劣化 ⇒ 回退 `--prefetch-depth 0`**）。


---

## §49 在线 worker 两块盘**不装 bun**：它们不跑 rollout（2026-09-25）

> 现场来源：`reports/online-offline-hot-switch-audit-2026-09-25.md` §I6（它当时被当成「下一个同款坑」）；
> 裁决/实施/误判留档 → `plan/online-offline-role-routing.plan.md` §9 ·
> `DECISIONS §2026-09-25-goalnn-online-worker-no-bun`。

**谁跑什么、谁需要 bun（唯一口径）**：

| 盘 / 链 | 隧道 | 跑 rollout？ | bun？ |
|---|---|---|---|
| `battle.tailscale.ipynb` | **tailnet** | ❌ | ❌ **不装** |
| `battle.cloudflared.ipynb` | **cloudflared 公网** | ❌ | ❌ **不装** |
| `battle.offline.ipynb`（Kaggle TPU，Kaggle 不给 tailnet ⇒ 只能走 cloudflared 隧道） | cloudflared | ✅ 自己跑 | ✅ **装**（cell 里那段） |
| `rollout.ipynb`（采样节点；2026-10-10 由 `rollout.cloudflared.ipynb` 改名） | **自适应**（tailscale 优先 / cloudflared 回落） | ✅ 自己跑 | ✅ **装**（`remote/rollout_node.py`） |

两块盘服务**不同的云机网络环境**（进不了 tailnet 的机器只能走公网隧道）—— **两条隧道都保留**，
各有用途。node 侧的 rollout（`kind=iter`）只在**自己跑 rollout 的链**上跑：离线盘与采样节点。

**落地**：`remote/tailscale_boot.py::ensure()` 不再调 `ensure_bun`；`BUN_INSTALL_URL` / `bun_path()` /
`ensure_bun()` **退役**（无消费者）；`resolve_bun` 的拒单消息改成「这份活派错了盘」+ 指路；
`kind=ppo` 本来就不碰 bun／ts_code，所以「不传 ts 代码」这一半不需新代码，只用守卫用例钉住。

**两个被拦截的错误形状（都要记住）**：① **「退役 cloudflared 盘」** —— 它走的是**另一条隧道**，
是那一类云机的**唯一**接入方式，不是「多余的第二份实现」（把**能力归属**当成**接入方式**判）；
② **「给两块盘补装 bun」**（§46 当时那个修法）—— 那是给「不该被派 kind=iter 的盘」修路；
真正的答案是它们根本不跑 rollout。


---

## §48 「离线 = 发一份 kind=run 队列项」那条腿退役：离线课由云机取包接手（2026-09-25）

> 现场来源：`reports/online-offline-hot-switch-audit-2026-09-25.md`（§4-L3 / R3）+ 用户裁决；
> 裁决与残留清单 → `plan/online-offline-role-routing.plan.md` §7（口径 §7.0、不许碰的两条 §7.0.1）。

**裁决（用户口径）**：离线场景里**没有「一整段」这个中间概念**——云机接手一门课就一直跑，直到
① 跑完整个课程；② 云机配额/预算用尽；③ 人工停机/停课；**能传回来多少是多少**（已跑完的轮尽力
补传，不为凑完整卡住在飞的那一轮）。所以队列里的「整段 job」不是离线场景的载体，它只是
`kind=run` 这条**残留路径**的形状。

**为什么退役**：那条腿（本机发一份带段长的 `kind=run` 队列项、随后等 8h）与取包链
（`--export-bundle` 任务包 → 云机 `/offline/tasks` → 取包 → 跑完回传）**干的是同一件事**，
是两个执行者——2026-09-25 云机接错盘事故的结构。裁决：**取向 1（源头砍掉，砍在发布点）+
取向 3 的机制作尾巴；取向 2（只给离线盘）否决**（`role=offline` 的消费者当时并不存在，
要成立就得新造并部署一个）。

**实施形状**（P5）：

| 位置 | 现在 |
|---|---|
| `trainer/loop_steps.py` | 发布端（`_remote_run_segment`）删除；`RUN_WAIT_DEFAULT_SEC` / `_run_wait_sec` / `--run-wait-sec` / `rl.run_wait_sec` 一并退役（**没有 8h 白等这回事了**） |
| `trainer/loop_round_steps.py::step_course_iter` | 离线课（来源 `run` 或写了终点值）⇒ 一行指路 + `ROUND_OFFLINE_EXIT`：**不采样、不发队列项、不等、不进账本** |
| `biz/loop_round.py::resolve_collect_mode` | `COLLECT_SEGMENT` → `COLLECT_OFFLINE`：**绝不**回落 `COLLECT_LOCAL`（回落 = 本机偷偷自己采样、与云机双跑） |
| `trainer/loop_steps.py::_remote_ppo_publish` | **咽喉点守卫**：带 `plan_bytes` 而不带 `export_path` ⇒ `SystemExit`，消息指路 `battle.offline.ipynb` + `--export-bundle` |
| `remote/worker.py::run_job` | `kind=run` **响亮拒收**（最前，零指令零下载；不是「当成 iter 跑一轮」——半跑会产出权重、让控制面看着像在推进） |
| `remote/run_loop.py::run_plan_job` | 保留但**无生产调用者**：它是「从首轮结果续下去」的唯一入口，`tests/remote/test_run_loop.py` 的 4 组段语义回归挂在它上面 |
| `kind=run` 的 **manifest 形状** | **保留**（`--export-bundle` 仍造它，只是 `register=False` ⇒ 只建 job 目录当打包源、不进待领池） |
| 配置（`rollout_src=run` + `run_iters`） | **不动**：它是「这门课由云机接手」的既有声明，也是导出腿的终点口径（删字段会让本机悄悄退回自己采样） |

**离线盘报名（新）**：跑 `battle.offline.ipynb` 的云机**不碰队列**（它走清单/取包/租约/补传），
所以角色头此前只在 worker 的 peek/claim 面上被读 ⇒ 离线盘在 hub 眼里是匿名的、「本环境有没有
离线盘」这个读数恒为空。现在：`remote/offline_boot.py` 的**每一个** hub 调用都带
`X-Battle-Offline: 1`（`_headers()`，本模块不 import `remote.*`，故头名/值两份拷贝由测试守逐字
相同），hub 在 `/offline/*` 前缀上记一次（`?worker=` 取身份，清单/取包记成 `<offline>`），
`/admin/queue.offline_disk` 报出：`recent`/`recent_n`/`last_seen_ago` + **`stale_jobs`**
（还挂着的 `role=offline` 待领项 = 盘上遗留 / 手写参数 / 混部期旧 hub）+ `hint`。

**没动的两条（用户点名保留）**：① 离线云机**串行跑多门课**（`/offline/tasks` 清单 + `drain`
驻守 + claim/heartbeat/release 租约 + 预算/空闲上限，空队列正常收工）；② **notebook 里不写课程名**
（`requested_courses` 空 ⇒ 清单发现）。`/offline/*` 与任务包格式**一个字节都没改**（既有取包链
e2e 全绿）。

**门禁**：`nn-python-gate` 2484 passed（ruff + mypy + tests/+e2e）· 新增
`tests/trainer/test_offline_leg_retired.py`（13 条：发布点枚举 / 咽喉点响亮拒 / worker 拒收 / 本机循环
收官 / 读数 / 报名）· dashboard `bun run typecheck` + 1158 测试绿（文案改词同步）· 一条
`DECISIONS`。

---

## §47 归属（role）：job 自己说「该由哪块盘执行」；认领咽喉点两道闸（2026-09-25）

> 现场来源：`reports/online-offline-hot-switch-audit-2026-09-25.md`（L1–L6 / I1–I6）+ 用户四项裁决；
> 设计与实施 → `plan/online-offline-role-routing.plan.md`（§8 是评审 A–K 的处置表）。

**症状**：课程热切模式时，**历史 job 的归属跟着跳**。最锋利的一条：盘 A 两小时前因为节点上
没有 `bun` 被拒的那个 `kind=run` job（整段自主），在课程切成**在线**之后被**另一块盘**领走——
它有能力跑，但它不该跑；日志上一切正常（队列在降、心跳在跳），只有一行「离线课整段交领」
事后能对上账，而那一行的判据本身就是错的（见下）。

**根因（三条，互相放大）**：

1. **归属不是 job 的属性**：`claim_next` / `peek_jobs` 用 `mode_of(course)` 判「谁能领」——
   mode 住在 hub 内存表、控制台可热切、重启即回启动参数，用它当判据等于把归属交给一个易变的开关。
2. **认领面有四条腿，闸只在其中三条上**：`claim_next`、`peek`+`claim`、按 id 直领（`claim_job`，
   原本**零校验**）、以及 **push 派发**（`push_dispatch._dispatch` → `Hub.claim`，**不经过** `claim_job`）。
   各写各的判据必然漂（第 4 条腿就这么漏了）。
3. **能力 ≠ 归属**：`--offline` / `X-Battle-Offline: 1` 原本是**能力声明**（「我能自主跑完整段」），
   而 `kind=run` 整段**确实**由在线盘跑得动（审计 §3）⇒ 能力闸拦不住「有能力的盘接走不属于它的活」。
   这是把 *capability* 换成 *policy* 的正当理由（supersede `DECISIONS.md:1634` ③）。

**修法（落成不变式）**：

- **`manifest.role ∈ {offline, online}`，发布时定死**（`publish_job`，`kind` 的同一快照：
  `run ⇒ offline`，`iter/ppo/bc ⇒ online`；`MANIFEST_KINDS`/`KIND_ROLES` 共用一份全集，穷举用例钉住）。
  字段**可选**（旧 job 无它 ⇒ `role_of` 按 kind 兜底，不拒单），但一旦存在必须合法。
  显式 `role=` 可覆盖（逃生口）；不落 `MANIFEST_OPTIONAL_DEFAULTS`（那会造第二个事实源）。
- **闸下沉到 `_JobStore._claim_locked`**（租约写入的唯一临界区）⇒ 四条腿天然同源；
  判据函数只有一份 `role_blocked(job_id, role) -> "" | "parked" | "role"`：
  派发面用它**过滤候选**、临界区用它**拒绝**（同一份尺子两个方向）。
- **两道正交的闸**：归属闸（job 级，`manifest.role`）+ **停摆闸**（课程级，`mode=offline` 且请求方
  不是离线盘）——后者是 2026-09-20 的既有语义，**保留**（离线课的活留给切回在线，`pending_n` 不降）。
- **worker 侧复用既有载体、不新增第 4 个模式载体**：`CFG["offline_worker"] → --offline →
  X-Battle-Offline: 1`，头名与取值**逐字节不变**（改名只会让混合部署里的带标 worker 静默掉线），
  只有语义从「能力」升为「归属」。**claim 也必须带头**（旧代码里这条头从未出现在 claim 上；
  闸下沉之后，只在 peek 上带头 = 带标 worker **自锁**：peek 绿、claim 红）。
- **取包端点补 mode 闸**（`_get_task_pack`）：包在盘上 ≠ 该发给你（切离线时自动导出且「已有包不动」
  ⇒ 切回在线后包还在）。只在「表里有它且明确 online」时 409；冷课/未扫到的课照旧放行
  （与 `_task_pack_miss_candidate` ① 同规）。
- **归属可见**：`/admin/queue` 每行加 `roles: {jid: role}`。**不**报 `claimable` 布尔——
  「可不可领」是**相对请求方角色**的属性，观察者不带角色，任何布尔都会误导。

**行为变更（必须点名）**：带 `X-Battle-Offline` 的盘**不再兼领在线盘的活**（旧注释里明写过
「带标 worker 仍可领在线课」）——一个盘一种任务，用户 2026-09-25 裁决。
`DECISIONS.md §2026-09-25-goalnn-role-routing`。

**被否决**：新增独立 `X-Battle-Role` 头 / `--role` 参数（= 第 4 个模式载体，与「模式只有一个来源」
自相矛盾，且旧 worker 不带新头 ⇒ 静默掉线）· `role` 进 `MANIFEST_OPTIONAL_DEFAULTS`（静态默认值 = 第二个事实源）·
`NN_ROLE_ROUTING=0` 回退开关（它把「一个盘一种任务」变成**可选**，正好在最需要它的混部期复现事故；
回滚面已在笔记本/CLI + 本提交同批）· 只在各调用点加闸（push 腿必然漏）· 归属缓存永不失效
（重发覆盖 manifest 就谎报；改为 `publish` 里 pop）。

**违反后果**：归属写在调用点 ⇒ 新加一条腿就绕过闸，而绕过的表现是静默的（活被错的盘领走、
日志正常）· 归属读 mode ⇒ 每切一次模式历史 job 跳一次（本轮事故）· claim 不带头 ⇒ 带标 worker
自锁（peek 说能领、claim 当场拒）· 取包端点不查 mode ⇒ 离线盘能取走在线课的包跑整段（L6）·
`/admin/queue` 报 `claimable` 布尔 ⇒ 排障的人拿着一个与请求方角色无关的答案去定位「为什么没人领」。

**真机验证点**：`整段交领：` 那一行的判据是 `job_role(jid)==offline`（不再读 mode）·
`/admin/queue` 的 `roles` 与 `pending_n` 一起看（「队列不降」是在等另一块盘）·
worker 侧两条 HTTP 面（`/jobs/peek`、`/jobs/{id}/claim`）都应带 `X-Battle-Offline: 1`（离线盘观察），
在线盘**一条都不带**。

---

## §46 在线腿（tailscale 盘）从来不装 bun：切到在线课程后 worker 每单零下载拒单（2026-09-25）

> ⚠️ **本节的修法已被推翻（同日，见 §49）**：结论「在线腿必须自己装 bun」是错的 ——
> 两块在线盘**不跑 rollout**，不该收到 `kind=iter`；`ensure_bun()` 已退役。本节留作事故现场记录
> （症状与日志仍是真的），**别再按它的修法改代码**。

**症状**（用户真机日志，`battle.tailscale.ipynb`，`mode=rl/pull`，Tesla T4）：

```
[01:39:43] [worker] job abfef8f7398938b6 REJECTED: 节点上找不到 'bun'（kind=iter 需要 bun 跑 rollout）
           —— bun 必须随节点引导装好，且装 bun 要发生在装 tailnet/代理之前 — skip (not retried)
```

之后连续 47 次轮询空转（hub 没有第二个能跑的 job）—— 一单都没开始。

**根因不是「装不上」，是「从来没装」**：`battle.tailscale.ipynb` 的 cell、`remote/notebook_boot.py`、
`remote/tailscale_boot.py` 三处 `git log -S bun` 全空；而 `battle.offline.ipynb` 的 cell 里一直有那段
（`curl -fsSL https://bun.sh/install | bash` + 把 `~/.bun/bin` 前置进 PATH，且刻意放在装 tailnet **之前**）。
所以只有「课程切到在线 / 换盘」才暴露。worker 侧的能力自检（`plan/train-mode-hot-switch` L3.2，
`f274ac1b`）只是把这个失败从「payload+code.zip+ts_code.zip 下完 3.42MB / 12.1s 之后才炸」**前移到零下载**，
不是新引入的缺陷。

**修法（模块侧，不必重发 notebook）（⟵ 已被 §49 推翻，不要照着改）**：`remote/tailscale_boot.py` 新增 `bun_path()` / `ensure_bun(log)`，
由 `ensure()` 在**第一条语句**调用 —— `ensure()` 是在线腿（`notebook_boot.run` → `tailscale_boot.ensure`）
与 Colab 离线腿（`offline_boot.ensure_tailscale` → `tailscale_boot.ensure`）共用的「让节点具备 rollout
环境」入口，顺序因此天然正确，调用方不必记得这条约束：

- 已装（`PATH` 命中，或 installer 落点 `~/.bun/bin/bun`）⇒ 跳过；
- 未装 ⇒ **在 `platform_net_env()` 里**跑 installer（userspace tailscaled 的本地代理只转发
  Tailscale IP，代理一改就再也装不上；`platform_net_env` 负责还原引导前的平台代理）；
- 装成 ⇒ 把 `~/.bun/bin` **前置进 `os.environ["PATH"]`** —— installer 只改 shell rc，
  当前进程的 PATH 不会自动更新，而 `resolve_bun` 只认 `shutil.which`；
- 装不上 ⇒ **只记日志不抛**：能力缺失的唯一判定点仍是 `resolve_bun` 抛 `ProtocolError`。
  两处都判会分叉成两条事实源，还会把「装 bun 失败」升级成「引导失败」，连能跑的单一起拒掉。

**覆盖范围要说清**（别以为一改全绿）：Kaggle 上的**离线盘不走 tailscale**（`offline_boot.py:33` 明确
跳过全部 tailscale 步骤），因此不经过 `ensure()` —— 它的 bun 仍来自 cell 里那一段（一直有）。本次修复
命中的是**在线腿**，以及在 Colab 上会走 `ensure()` 的离线腿。

**不变式（已作废，见 §49）**：~~任何「让节点具备 rollout 能力」的入口，都不得在 bun 就绪之前改写
代理环境~~ —— 本条已不存在：两块在线盘不再具备也不需具备 rollout 能力（不装 bun），旧的顺序契约随之消失。

**交付链提醒**：`tailscale_boot.py` 由 notebook 从 GitHub raw 拉 ⇒ 修好要 **push + 重开会话**
（`battle.tailscale.ipynb` 旧的「有缓存先用缓存」当天才改成「每次刷新」，在该修复生效之前，
`/tmp/battle-boot` 里那份旧文件会继续被用）。

## §45 首次跑死在补 TS 运行时那一步：产物目录还不存在就往里写 zip（2026-09-25 云机实测）

**症状**（用户真机日志，`battle.offline.ipynb` 全新一跑）：取包、铺代码都顺利，紧接着

```
[00:11:39] [offline] 代码就位: /tmp/worker-code（1710636 bytes, sha12=51e0678bb5c5，来源 任务包 …）
[00:11:39] [offline] 未捕获异常 FileNotFoundError: [Errno 2] No such file or directory:
                     '/kaggle/working/battle-offline/x20-dodge-l1/run/ts_code.zip'
```

整个 cell 死在 rollout 之前 —— 现场看不到任何「下一步该做什么」，只能看着一句 errno 报错。

**根因**：`ensure_ts_tree`（plan/offline-rerun-local-first §4.1 第 5 条）在「本机没有 `ts_code/`」
时从包里补 TS 运行时，直接 `(dest / "ts_code.zip").write_bytes(raw)`。而**首次跑**时
`dest`（`<work>/run`）还不存在 —— 它是 `run_loop`/`import_bundle` 建的那个目录。产物目录**已有**
（本机优先那条腿）时目录当然在，所以这一路只在「全新一跑」时炸：`ensure_code` 的写盘是**有条件的**
（只有 `manifest.json` 读得到才修 `code.zip`，全新一跑没有 manifest ⇒ 不写 ⇒ 不暴露同一个坑），
`ensure_ts_tree` 的写盘是无条件的 ⇒ 只有它炸。

**修法**（最小改动）：写之前 `root.mkdir(parents=True, exist_ok=True)`。
为什么不「等 bundle 导入来铺」：本机优先那条腿**不导入包**（argv 不带 `--bundle`），TS 树只能由
这个函数铺；两条腿共用一个函数，就在函数里把目录准备好。

**为什么此前没有测试拦住（教训，比 bug 本身重要）**：`e2e/test_offline_training_e2e.py` 只覆盖
**hub 侧**（能力闸 / 归位 / 读面 / 取包），云机侧只有单测，而单测的产物目录**全是预建好的**
（`_artifacts()` 夹具）⇒「全新一跑」这条最常见的路径**从来没人走过**。现在两层都补上：
单测 `test_ensure_ts_tree_fills_a_dest_that_does_not_exist_yet`（红过）+ e2e
`test_a_fresh_run_lays_down_code_and_ts_tree_before_the_loop`（真导出器写的包 → 真 `run_one_course`
→ `run_loop` 注入点，断言「run_loop 起来时产物目录已存在、`ts_code/` 与 `ts_code.zip` 就位、
argv 带 `--bundle`」）。两条都在未修版本上复现过同一条 errno。

**不变式**：`ensure_ts_tree` 对「产物目录不存在」「目录在但树缺」「树在」三种输入都要能走完
（前两种要能把目录/树建出来，第三种不重解）。

**第二层（同一条报障的第二次真机，08:37）**：同一个 errno 又出现一次，而这次 `offline_boot.py`
里**已经有那行 mkdir**。日志自证刷新到位（`引导模块 offline_boot.py 已刷新（sha12=608920196dc0）`
= 磁盘那份正是含修复的版本），可报错照旧 ⇒ **跑的不是磁盘那份**。

真因在 notebook 侧：`_load_boot` 每次会话只**刷新磁盘文件**，而同 kernel 里上一次 Run 已经
`import` 过 `offline_boot` ⇒ `sys.modules` 里那份**旧模块继续被 import 命中**（同 kernel 不重载）。
于是「内存跑旧代码、日志 sha 打磁盘新版」—— 那行 sha 取的是 `(dst_dir/"offline_boot.py").read_bytes()`，
读的**是磁盘**，所以 09-22 那次「把实际加载的 sha 打进日志」的加固被整个绕过。

**识别指纹（最硬的一条：用行号抓）**：traceback 帧行号与该行**磁盘文本对不上**。现场
`ensure_ts_tree` frame @ **870**，配的源码文本是磁盘新版 870 行的 `if (root / TS_TREE_NAME).is_dir():`，
而实际动作是 `write_bytes`。按版本对表：048d25bb（07:42 那版）`write_bytes@870` 且**没有 mkdir**；
b697a2cd `write_bytes@890`；bf05ac21 `mkdir@895 / write_bytes@896` ⇒ **内存里跑的是 048d25bb**
（`run_one_course@1139`、`run@1290` 也衬得上帧行号 1232 / 1330）。「帧行号来自执行版、源码文本来自
磁盘版」这个错配本身，就是「执行对象 ≠ 磁盘文件」的判据。

**修法**：① notebook 导入前 `for _m in ("offline_boot", "tailscale_boot", "remote.offline_boot"):
sys.modules.pop(_m, None)`；② `offline_boot.py` 新增 `BOOT_SELF`（内存指纹常量），notebook 日志打
`getattr(offline_boot, "BOOT_SELF", "<missing>")` —— **磁盘 sha 骗得过，模块对象骗不过**。
测试：`test_offline_boot.py::test_boot_self_fingerprint_is_present` + `test_offline_notebook.py`
三条断言（含「pop 必须在 import 之前」）。

**两个盘都改了（同日）**：`battle.tailscale.ipynb` 的 `_load_boot` 原来停在更早的形态
（「有缓存先用缓存」+ `_branch.txt` + 无 sha 日志 + 无 `sys.modules.pop`）—— 一并升到与
offline 盘同级。两个盘的 loader 是**各自内联的两份**（没有共享实现），所以漂移风险靠
`tests/remote/test_notebook_boot_refresh.py` 守：关键行为（`已刷新` / `@ sha12=` / `用上一份缓存继续` /
`.replace(_dst)` / `sys.modules.pop` / `BOOT_SELF`，加「先摘再导」顺序与「无 `_branch.txt`」）
做成一组 needle，两个 cell 各跑一遍。

**用户侧即时解**：**Restart kernel** 再跑（没重启的话，修好的 notebook 也挡不住已在内存里的那份）。

—— 全文（判定表 / §8 判据与上界）→ `plan/offline-rerun-local-first.plan.md` §6.1

## §44 云机不再写死课程名：hub 清单 + 领取租约（plan/offline-task-discovery.plan.md，2026-09-25）

**用户口径**：「云机不应该要在 `battle.offline.ipynb` 里配置离线课程名，它应该直接向 hub 问询，
逐个下载离线任务包并完成训练任务。」

**新读面 `GET /offline/tasks`**（只读）：默认列 `mode=offline` 的课 + 包在哪（名字/字节/sha/mtime）+
段元信息（`run_id`/`it`/`end_it`，从包的 `task.json`+`plan.json` 读）+ 新鲜度（`stale_reason` 复用
过期判据）+ 持有者 + 段内进度；排序 = `ready` 优先、同级按包 mtime 升序（最老的先跑）、`claimed`/`no_pack`
殿后。`?include=all` 才附带 `not_offline`（控制台排障；云机永远用默认）。**零副作用**：不触发重导、
不写账本、不动游标（触发重导仍是 `GET /offline/task-pack` 的专属特权）。
**候选面 = 课程表 ∪ 盘上的开课标记**（评审 S-1）：离线课本机不训练 ⇒ 冷掉/hub 重启后它从
1 小时新鲜窗里消失而包还在盘上；只认表会让云机得到「没有任务」而干等。

**租约 `POST /offline/{claim,heartbeat,release}`**（用户拍板 = 硬租约）：TTL **900s**（离线段是小时级，
与逐轮 job 的 300s 不同档）+ 60s 心跳；**惰性过期**（读时判，不养清理线程）；hub 重启即清
（与触发账本同口径，最坏情形由回传侧 `(run_id, it)` 首写幂等兜底）。**409 表达业务拒绝**
（被别人持有 / 已过期 / 不是持有人），**不用 403**——job 腿上「403 lease mismatch 被 worker 读成
ProtocolError ⇒ 报 job 失败 ⇒ 训练停腿」已经踩过一次。**租约不参与回传**：`/offline/artifact` 一行不改。
`worker_id` 由云机**持久化**在 `<work>/.worker-id`（评审 G1）：cell 中断后重跑是同一台机器，
hub 判 `mine` 直接续领（换新 token）；否则会白等 900s（Kaggle 上等于废掉整个会话）。要顶掉别人用
显式 `?takeover=1`。

**云机侧**：`CFG.course` 退化成**可选覆盖**——填了 = 老行为（顺序/校验一字不改，且**一次都不问清单**）；
留空 = 问清单 → 领租约 → 取包 → 跑完 → 交还 → 记 `served[course]=包 sha`（同 sha 跳课 = 防自激：
包没换就重跑同一段 ⇒ `run_id` 相同 ⇒ 回传全判 `duplicate`）。`queue_mode` 缺省 `"drain"`（跑完一批
继续驻守轮询），受 `session_budget_sec`（**新键**，与逐段的 `budget_sec` 泾渭分明）/
`idle_wait_sec` / 停机信号限制；`"once"` = 跑一批就收工。**老 hub（404）只探测一次**就降级回
「必须填 course」。租约的任何失败都只是日志（训练永不因网络停摆）。

**边界（与 plan/offline-switch-auto-bundle 同一句话的两半，评审 X1）**：**点名**（CFG 或清单）要跑的课
取不到包 = **异常**（跳过继续、全跳过响亮 `SystemExit`）；**队列本来就空** = **正常收工**（rc=0）。
**被否决**：软占位（两台同跑一门课会白烧一张卡，第二份回传被静默丢弃）· 只靠幂等不要租约 ·
hub 自己打包 · 用 403 表达租约不匹配。**真机残留**：两门课自动跑完 + 第二台 409 + 控制台看 holder
（`docs/nn.progress.md` 3.3 row 14，由用户跑）。

—— 全文（规则表 / 兼容矩阵 / 评审处置 G1–G7+S-1+X1–X3）→ `plan/offline-task-discovery.plan.md` §11

## §43 切离线自动出包 + 缺包自愈：不再让云机干等 30 分钟（plan/offline-switch-auto-bundle.plan.md，2026-09-25）

**现象**（用户报障，2026-09-25 18:46–19:14）：在线课切成离线之后，云机 `GET /offline/task-pack` 一贯 404——
每 15s 一条**固定文案**刷满 `hub_tries=10` 轮，转「等上传」模式，等满 `wait_pack_sec=1800` 后 `SystemExit`，
第二门课 `x20-dodge-l3` 一行没跑。整条链上有四处各自成立、合起来才致命：

1. **切离线不导出**：`launchTaskBundleExport` 此前只挂两处（开课 `course-lifecycle.openCourse` / 手动按钮
   `api/route.ts`）⇒ 热切离线后盘上根本没包；
2. **缺包零自愈**：hub 的 `_task_pack_gate` 只管「过期」，包不存在时连门都不进（`_get_task_pack` 直接 404）；
3. **云机 404 日志没有信息**：固定文案 ⇒「没导出 / hub 的 traj-root 不对 / 课程名不一致」三条表现逐字相同；
4. **一次取包失败吃掉整个会话**：`obtain_pack` 等到 deadline 抛 `SystemExit`，串行循环当场停 ⇒ 后面的课全不跑。

**修法（四层同改，逐层各自可判）**

- **控制台**：`setCourseMode` 在 hub 推送**之后**接一个派生动作（纯函数 `autoBundleDecision`，八条规则表）：
  非离线 / hub 没收下意图 / 逃生阀 / 导出忙 / 缺起点权重 / **盘上已有包** ⇒ 不导（有包**也不作废**——
  热切不是重开课，作废会让云机在导出窗口里探到 404）；缺包且可导 ⇒ 起一次导出。**任何结局都不改
  `setCourseMode.ok`**（模式切换本身已经成功）。
- **云机 404 日志**：`_http_error_parts(e)`（HTTPError 的 fp **只能读一次**，正文与字段必须同一份 bytes 出）
  把 hub 的 `path` / `known_courses`（含本门 ↔ 没有本门）/ 触发回执打进日志；409 也打正文。
- **hub 404 自愈门**：缺包时替这门课推一次控制台重导（另开一本 `_TASK_PACK_MISS_TRIGGERS` 账 +
  `TASK_PACK_MISS_TRIGGER_LIMIT=3` + 沿用 600s 节流）；到顶只指路手动，**不制造新的等待理由**；
  包重新出现 ⇒ 账本清零（否则一次上界用一辈子）。
  **候选面 = 盘上的事实**（评审 S-1）：表里明确 online 才排除，否则只要盘上有开课标记就替它导——
  课程表是「1 小时新鲜度扫描」的产物，而**离线课本机不训练**（`remote-jobs`/`training_log` 一小时后全变旧），
  只认表会在最需要自愈的场景里静默无作为。`_course_dir_live` 顺带认「**新鲜的包**」作活证据
  （包与 `task_pack_path` 同源推导，是文件系统事实）。
- **云机队列语义**：`PackUnavailableError(SystemExit)`（message 逐字不变）⇒ 记一行、**跳过继续下一门**，
  末尾汇总「完成 N / 跳过 M」且 M>0 ⇒ 非零 rc；全跳过 ⇒ `SystemExit`（响亮失败）。配置错误
  （课程名不一致 / 产物目录不完整）与训练 `rc≠0` **照旧立即停**。

**不变式**：切离线+无包 ⇒ 恰好一次导出且 `ok===true`；+有包 ⇒ 零导出且包**没被**挪进 `stale-packs/`；
hub 的 `triggered` 在缺包 404 与过期 409 里**同名不同义**（后者兼表「已有触发在飞」，靠 `trigger_note` 自解释）；
两本账 ⇒ 一个重导窗口内同一门课最多 2 次触发（**刻意**，不是 bug）。
**判据来源不许合并**（与本轮的 plan/offline-task-discovery 交叉）：本节的「全被跳过」= **CFG 点名要跑的课**
一份包都没拿到 ⇒ 响亮失败；那份 plan 的「清单为空」= 排队里本来就没活干 ⇒ 正常收工（rc=0）。

**被否决**：把「切离线要导出」写进 hub（hub 不是打包者，控制台才是唯一打包者）· 缺包时让 hub 自己
`export_bundle()`（造第二份打包逻辑）· 「有包也重导」（作废旧包 ⇒ 云机在窗口期探到 404）·
按包与 HEAD 的 `commit` 不符判过期（包是**代码快照**，但新鲜度只看 `init_weights` sha；比对另开工单）。

**真机残留**：E8（切离线 → 云机取包）由用户跑；`docs/nn.progress.md` 3.3 表 row 13 盯这条。

—— 全文与评审处置（F1–F9 / S-1 / X1–X3）→ `plan/offline-switch-auto-bundle.plan.md` §11

---
## §42 离线腿的 it0 基线：控制台在「离线开课」那一刻补评段起点（2026-09-24）

**缺口（不是猜测）**：离线档 = `courses.<课>.rollout_src:'run'`（本机不跑训练）⇒ it0 读数两条产路
都不通——云机侧 `remote/offline_eval.CloudEvalPlan.due()` 对 `it < 1` 恒 `False`（it0 是「本机主循环
的事」），而本机主循环的基线派发（`trainer/loop_core._maybe_dispatch_baseline_eval`）在这条腿上压根不在
场上。代价不是少一行：控制台的配对基线是 `evalIters.includes(0) ? 0 : evalIters[0]`
（`dashboard/src/server/iters.ts:1034`）⇒ 缺 it0 时退化成「拿第一条 eval 轮当基线」，随 run 起点漂移，
跨腿（如 x20-demo-mix vs x20-firstkill）失去共同锚。

**修法**：控制台「以离线模式开课」那一刻补派一次（`course-lifecycle.openCourse` →
`launchEvalA(course, '', 0, { baseline: true })` → `trainer/eval_a_once.py --baseline`）。评的是
**课程活动权重 `out` = 本段起点 W(0)**，也就是任务包 manifest 里 `init_weights` 的**同一份字节**
（导出即从 `args.out` 取；`prepareCourseForOpen` 缺文件时从课程 `bc` 字节复制播种 ⇒ 新课的 out 与
bc 同 wver，与历史腿的 in-loop 锚天然对齐）；`--iter` 恒 0，派发照走两腿共用那条路
（`dispatch_eval_round(baseline=True)`，账本按 `iter` 隔离去重、快照文件名分流都是现成的）。
同 wver 的 it0 summary 已落账 ⇒ 早退不重派（离线课「停课→重开」不重评）。

**两个坑（写下来免得下次踩）**：
- `baseline_summary_landed(traj_dir, wver)` 收的是**轮目录**（内部取 `traj_dir.parent / "eval_log.jsonl"`，
  `biz/eval_local.py:803-829`）——传课程目录会去读上一级的 `tmp/eval_log.jsonl`，**恒 False**（早退失效、
  每次开课白评一次）。本实现用同口径的 `eval_a_once._read_summary(eval_jsonl, w16, 0)`（读同一册、
  判据逐字相同）。
- `Path("")` 是 `.`（存在）⇒ `--ckpt` 空串会被当成目录去算指纹。TS 侧 `ckpt` 为空时**整条
  `--ckpt` 都不传**，python 侧显式判空（非 baseline 缺 ckpt 仍响亮退 2）。

**成本**：baseline 语料 = `EVAL_SEEDS[:n]`（`should_dual_track(n, baseline=True) = False` ⇒ 无轮转轨）
= **关数 × `eval_games_per_stage`**。x20 课（4 关 × 50）= 200 局，是 A-eval（4×100 双轨 400）的一半；
`eval_games_per_stage` 为 100/200 的课与 A-eval 等量。

**门禁证据**：`tests/trainer/test_eval_a_once.py`（+4 例：缺省取 out / 已落账早退 / 缺 ckpt 拒 / iter≠0 拒）·
`dashboard/tests/eval-a-baseline.test.ts`（argv 形状 + `shouldAutoBaseline` 三态）·
`course-lifecycle.test.ts`（逃生阀置位不起子进程）· ruff/mypy 全绿、`pytest tests/ e2e/` 2283 passed、
`dashboard` 1143 passed、根 `bun run check` 2139 passed。

**真机判据未取**（见 `docs/nn.progress.md` §3.3 第 12 条）：点一次离线开课 ⇒ `tmp/<课>/evalA.log`
出现 `[evalA] DONE it0 …`；**等第一轮回传落账后**（指标表的 it0 合成行需要 ≥1 条 `iter>0` 的
`iteration` 行）控制台出现 it0 行、配对基线回到 0。字节同一性有个秒级前提：回传轮会原子推进
`tmp/<课>/weights.json`，核对入口是 `[evalA] … wver=…` 那行 vs 包 manifest 的 `init_weights_fp`
（不自动对账——错了能看出来就够）。

---
## §41 离线 cell 重跑以本机产物为准 + hub 递包前判新鲜度（plan/offline-rerun-local-first.plan.md，2026-09-24）

用户 2026-09-24 口径两条：①「停止 cell 后再 run，应该要能接着机器上已经跑过的 it 继续跑，而不是从 hub 取
（可能过时的）任务包」；②「即使云机重启、之前的工作目录全丢，重新请求离线任务包时，hub 端也要基于课程的
**最新状态**重新打包（可能开课后已有离线 worker 回传了很多轮权重），避免重复训练浪费算力」。

### 现状（为什么用户会有①的体感）

起点计算（`run_standalone` 的 `start_from = state.last_it`）本来就是本机优先，坏的是另外三环：
`run_one_course` 无条件先取包（`wait_pack_sec` 缺省 **1800s**，等不到就 `SystemExit`）· `ensure_code`
无条件用**包里**的代码覆盖运行时 · argv 恒带 `--bundle` ⇒ `import_bundle` 无条件解压 ⇒ **包覆盖本机的
`plan.json`/`manifest.json`**（段参数、`end_it`、`code_sha256` 全换成包里那份）。所以真因是
「计划/代码被包改写 + 白等取包」，不是起点算错。

### 决定

1. **判据 `offline_boot.local_artifacts(dest)`**：`state.json` + `plan.json` + `manifest.json` 三件齐全
   ⇒ 本机优先。三件都要（`run_loop.load_planned_manifest` 就是这么判的）。
2. **本机优先 = argv 不带 `--bundle`**（`build_run_argv(local_first=True)` ⇒ `--artifacts` 单用；
   `run_loop.main` 一直允许它，只是此前没人走）。包降级为**代码/TS 的备源**，不再参与计划/清单。
3. **取包变可选**：`obtain_pack(optional=True)` —— `wait_s` 归零、不弹上传框、取不到返回 `None`（**不抛**；
   `0s` 的既有语义是"不等待，立刻报错"，与本模式无关）。本机有进度时不再为取包白等。
4. **半截产物目录响亮拒**：有 `state.json` 而缺计划/清单 ⇒ 拒（两条出路：补回缺件 / 清空 `dest`）。
   理由：让包补齐会走 `ArtifactStore.start` 的"plan_sha/run_id 不符 ⇒ 重开一段"分支 ⇒ 本机 `it-NNN`
   被**重跑覆盖**。绝不静默重跑。
5. **代码/TS 跟着产物走**（`ensure_code` / `ensure_ts_tree`）：候选 = `<dest>/code.zip` → 包 → hub `/code`，
   逐候选用 **`<dest>/manifest.json` 的 `code_sha256`** 选中；全部对不上 ⇒ 拒且**不写 `CODE_DIR`**；
   选中字节 ≠ 现盘 `<dest>/code.zip` ⇒ **用同 sha 副本修复**它（`run_loop` 读的是那份：
   `_read_opt_file(root, "code.zip")`；不修会在 worker 侧报"传输损坏"，一条指向错误原因的报错）。
   TS 同规（`ts_code_sha256`），已有 `ts_code/` 就直接用、不重解。
6. **`CFG.force_pack` / `CFG.task_zip` = 显式老行为**（包覆盖计划/清单，日志写明本机 it 与计划区间）。
   `CFG.force_pack` 是本 plan 新加的 notebook 键（`tests/remote/test_offline_notebook.py` 的 `CFG_KEYS` 守着）。
7. **G3 文案**（`run_loop._drive`）：`todo` 空时区分「本机段落已完成（it{N} ≥ end_it{M}）——要用新段请清空
   产物目录 / 等新包（或置 `CFG.force_pack`）」与「计划内的轮次都已在产物里——无事可做」。
8. **为什么决策住在 `offline_boot` 而不是 `run_loop`/`bundle`**（评审 F1，P0）：notebook 每次会话从
   **GitHub raw 刷新** `offline_boot.py`（+`tailscale_boot.py`），而 `remote.run_loop`/`remote.bundle` 来自
   **代码快照**（`ensure_code` 解出的 `code.zip`）——正是本机优先要保护的那份，可能很旧。把新开关写进
   `run_loop` 会在**本 plan 要救的那台机器上恰好不生效**（旧快照 = 老实现），而新 flag 传给旧
   `run_loop.main` 直接 `unrecognized arguments` 崩。
   **不变式（三份代码）**：同一进程里住着 ① raw 刷新的 `offline_boot.py` 与 ② 产物 `code.zip` 的 `remote.*`；
   跨这条边界只允许走两条腿都认的东西（argv / `--artifacts`），**不得**新增只有新代码认识的参数。

### 被否决（评审 F3/F4 的现场证据）

`bundle.preserve_existing` + `safe_extract_zip(skip_existing)` + `run_loop --force-pack` 一并砍掉：
(i) **跨层 version skew**（见上）；(ii) `import_bundle` 的逐件对账读的是**落点文件**（`bundle.py` 的
`f = root/name; raw = f.read_bytes()`），保留件按定义与包索引不符 ⇒ 第一次真实重跑就
`ProtocolError("… 与索引不符（搬运截断/损坏？）——拒收")`；(iii) `skip_existing` 只跳**已存在**件，
缺失件仍会被包写入（`code.zip`/`it-N/weights.json`）⇒「本机 manifest + 包里代码」混血，而失败现场是
worker 侧 `RetryableError("code_sha256 不匹配——传输损坏")`（白烧重试后死于误导性文案）。
另外：进度停滞时**自动清空 `dest` 重开**也被否决（那就是静默重跑）。

### §8 附则：`GET /offline/task-pack` 的新鲜度门

判据（`hub_server.task_pack_stale_reason`）：`sha256(tmp/<课>/weights.json)` ≠ 包内 `init_weights.json`
的 sha ⇒ 过期。**可满足性有据**：导出就是 `init_weights_path=args.out` 的**原字节**，而课程 `out` 恒为
`tmp/<课>/weights.json`（`_land_offline_round_extras` 推进的同一个文件）。
决策（`decide_task_pack`，纯函数）：`trigger`（触发控制台 action `exportTaskBundle` —— 控制台是唯一打包者，
hub 只触发；`common/net_http.urlopen` 保证回环不走代理）⇒ 409「已触发重导，请稍后重试」；`throttled`
（同课 600s 窗内不重复触发）⇒ 409；`give_up`（连续触发上界 **2** 次仍过期）⇒ **照发旧包 + 一行告警**；
**判不了（索引不可读 / 课程还没权重）⇒ 照发**（本端点首先是文件递送）。
* **为什么必须有上界**：只要还有别的 worker 在回传，`weights.json` 就一直在动 ⇒ 判据是**移动靶**；
  没有上界时云机会被 409 卡到 `wait_pack_sec`（30 分钟）然后 `SystemExit` —— 那就从"白烧算力"变成
  "白烧整台机器"。到顶照发时起点仍由 resume 锚点兜（包与锚点互补，起点 = max(包 it, 锚点 it)）。
* **为什么不 hub 自己重打包**：那会造出与 `run_rl --export-bundle` 分叉的第二份打包逻辑（原注释"不造第二份
  真相"）。打包只有一个产地 = 控制台/python 侧；hub 只触发。
* **404 窗口是刻意的**：重导先作废旧包（挪进 `stale-packs/`），窗口内取包会 404 —— 这正是"不拿旧包"的代价；
  重导失败有 `restoreTaskBundle` 把旧包放回。
* **409 的正文要到云机日志**：`offline_boot.fetch_task_pack` 为 409 单开一支，把正文里的 `error` 打出来
  （原来只打一个 code，排障等于没有信息）。

### 证据（真代码 / 测试）

* `nn-training/remote/offline_boot.py`：`local_artifacts` / `describe_local_vs_pack` / `obtain_pack(optional=)` /
  `build_run_argv(local_first=)` / `ensure_code`（三源 + sha 门 + 修复）/ `ensure_ts_tree` / `_http_error_body`，
  以及 `run_one_course` 的判定表；顺带修掉一个既有崩溃：`live_backfeed=False`（或 hub 不可达）时 `tok_file`
  从未赋值却传进 `build_run_argv` ⇒ `NameError`（纯离线盘一直没跑到）。
* `nn-training/remote/run_loop.py`：`_drive` 的两种"空 todo"文案（G3）。`--bundle` 分支与 `bundle.py` **未改**。
* `nn-training/hub/server.py`：`TASK_PACK_INDEX_NAME` / `CONSOLE_URL_ENV` / `TASK_PACK_STALE_THROTTLE_SEC` /
  `TASK_PACK_STALE_TRIGGER_LIMIT` / `task_pack_stale_reason` / `decide_task_pack` / `pack_index_part_sha` /
  `trigger_task_bundle_export` / `reset_task_pack_triggers` + `_get_task_pack` 的新鲜度门。
* 测试：`tests/remote/test_offline_local_first.py`（20 条：判定表 / sha 门 / 修复 / 半截目录 / optional 取包 /
  argv 形状）· `tests/hub/test_offline_task_pack.py` 新增 11 条（新鲜⇒逐字节一致 / 过期⇒409 且恰好触发一次 /
  节流 / 上界⇒照发 / 控制台不可达⇒降级 / 无权重⇒照发 / busy 视为成功）· `tests/remote/test_run_loop.py` 新增 2 条
  （`--artifacts` 单用合法且不动本机 plan/manifest · G3 文案）。

## §40 opt blob 只装优化器状态、权重走内容寻址：每轮上行 −35.3%（plan/opt-blob-diet.plan.md，2026-09-24）

用户 2026-09-23 指令：把「同一份权重传两遍」这件事的精减写成 plan。实测（`tmp/x20-clutch`
it174–176 真产物 + `tmp/opt_wire_probe2.py` / `tmp/opt_blob_shape.py`）：上行 result v2 =
**760,658 B/轮**（slim 已开），其中 `weights_json`（gz）281,782（37.0%）· opt tar（gz 477,988）里的
`model.pt` **268,996（35.4%，gzip 压不动，1:1）** · 同 tar 的 `opt.pt` 208,783（27.4%）· JSON 头 ~1,100。
`model.pt` 与同一个 POST 里的 `weights_json` 是**同一份权重**。

### 决定

1. **`pack_opt_tar` 只打 `opt.pt`**（`model.pt` 从此不进 tar）——`opt.pt` 是每轮必变、跨轮续跑真正
   需要的唯一状态。红线（minimize-payload §1.3-1）：**不得量化 / 降质 / 裁剪**。
2. **权重走内容寻址的 `init` blob**：`BLOB_NAMES` 加 `init`，`sha = manifest.init_weights_fp`
   （**复用既有字段**——它的定义就是 `sha256_file(args.out)`，与内容寻址的要求逐字一致；加一个同义的
   `init_sha` 只会造第二份真相），raw = 该轮 `init_weights.json` 原样字节。**manifest 字段集不变**。
3. **worker 侧五源优先级**（`worker._resolve_weights`；`job_dir/init_weights.json` **只解析一次**）：
   W0 payload → W1 `blob_cache/<init_weights_fp>` → W2 `preloaded["blobs"]["init"]` →
   W3 `GET /jobs/{id}/blob?name=init` → W4 tar 里的 `model.pt`（旧形状兜底）。
   四源皆尽**且**无 `model.pt` ⇒ `ProtocolError`（**绝不**静默 warm-start）；瞬时失败（5xx/网络/字节
   sha 不符）⇒ `RetryableError`（释放租约重领重下；报成确定性失败 = `report_job_failure` 停腿）。
4. **「稳态零下行」靠一行新代码**：`run_job` 产物段把 `weights.json` 原始字节也写进
   `blob_cache/<sha256(raw)>`（`_cache_produced_weights`，与 opt tar 缓存同一手法）。下一轮 hub 的
   `init_weights_fp` = `sha256(args.out)` = 同一份字节 ⇒ 同会话 100% 命中。
   **缺它 = 每轮净亏 110 KB**（上行省 268,996 而下行多付 379,114）。opt 今天稳态命中的机制就是这个。
5. **顺序（最容易做错的一处）**：解析必须落在 **BC 的 early-return 之后**（BC 的 `init_weights_fp`
   是哨兵 `"bc"`）、`run_iter_rollout`（它的 `--weights init_weights.json` 相对 job 目录）与
   `ppo_engine.build_ppo`（arch 从权重读，缺文件会静默退回默认 64/8/128）**之前**。
6. **哨兵 sha**：`init_weights_fp ∈ {"", "bc"}`（BC job / 全新 run 首轮）⇒ **零 blob 请求**。
   节点侧索取 `init` 还要过 `manifest.slim` 闸（非 slim 臂的权重就在 payload 里 = W0）。
7. **升级顺序**：先停所有 worker → 升 hub → 升 worker；回退粒度 = **PR revert**（**禁半套**）。

### 账（三条腿）

| 腿 | 现状 | 改后 | 差 |
|---|---|---|---|
| 上行（每轮） | 760,658 | ~491,662 | **−268,996 B（−35.3%）** |
| 下行 opt blob（稳态命中） | 0 | 0 | 0 |
| 下行换机首次（miss） | 890,880 | 593,920 + 379,114 = 973,034 | +82,154 B（+9.2%，罕见事件） |
| blob_cache 每轮占用 | 890,880 | 973,034 | +9.2%（无 quota 是既有待拍板项） |

口径注（评审 F8）：`268,996` 是**单文件** `gzip(model.pt)`；真实 tar 级减量是
`gzip(整 tar)` 之差 **477,988 − 208,783 = 269,205**（差 209 B）。两者都在噪声内。

> **绝对值不是常数（2026-09-24 实测）**：`result_bytes` 随 `opt.pt` 的可压缩性漂——同为
> 590,451 B 的 `opt.pt`，it176 压到 208,697 而落地冒烟的 128 步新生 Adam 态只压到 489,055。
> 可判据的不变量 = 去掉 `model.pt` 成员的**差值 −262,790 B（本机反事实实测，−25.4%）**。
> 详见 plan/opt-blob-diet.plan.md §5.2。

### 被否决

① 在 worker 里为 `init` 另写一条下载路径（会漏掉 `bulk_sched` 的优先级/让路/重抽账）；
② hub 侧重打 tar（sha 漂移的老坑）；③ 用「是不是同一个 worker」当命中判据（要 hub 侧 inventory +
TTL + 谎报处理，且换机省不掉）；④ 新增 `init_sha` manifest 字段（第二份真相）；
⑤ 保留 `model.pt` 让旧 worker 不炸（= 没做，改由升级顺序替代）；⑥ 给 `_resolve_blob` 加 `cache`
开关（现有路径已在命中/下载后无条件 `_cache_blob`，init 复用即得）。

### 落地时测出来的四处与设计文档不同（已同步文档正文）

① `_resolve_weights` 四源皆尽时**返回 `none` 而不抛**（只有 restore 段知道 W4 在不在），
契约 = `(path | None, src, wire_bytes)`；拒绝（`ProtocolError`）与瞬时（`RetryableError`）都用**抛异常**
表达；`kind=iter/run` 的 rollout 用不上 W4，所以那两类 job 在解析后**立即**由 `run_job` 响亮拒绝。
② 节点侧索取 `init` 要 **`slim` + 64-hex 两道闸**：只靠 64-hex 时，`slim=False` 臂（发布端**不落**
init blob）会被要求补一个永远不存在的 blob ⇒ **428 死循环、job 永不完成**（`e2e/test_multi_course_single_hub_e2e.py`
抓到）。判据抽成纯函数 `worker_server.missing_blobs(manifest, sent, cached)`。
③ payload 携带权的判定门是 **`use_opt_blob`**，不是 `use_init_blob`：`use_opt_blob = slim AND 有 opt 字节`
⇒ 有 opt blob 就必然也有 init blob，两者等价；写成后者会把首轮/冷启动改成「不带」，多一处可漂的地方。
（改造前这条由 `rollout_spec ⇒ keep_init_weights=True` 顺手蔽着——**那份强制正是本项要取消的**。）
④ 产物缓存抽成 `worker._cache_produced_weights(blob_root, raw, log)`，让「产出的权重进 `blob_cache`」
这条不变式可被单测直接钉住（`run_job` 那一层要真 torch）。

### 判据

`nn-training/tests/remote/test_opt_blob_shape.py`（15 用例：tar 形状 / 五源优先级 / 失败分类 / 哨兵 /
产物缓存闭环 / `missing_blobs` 两闸）· `test_remote_ppo.py`（blob 端点 `?name=init` 200 · 未知名 400 · 缺失 404（同一白名单路径） +
payload diet + slim=false 臂不落 init blob）· `test_remote_iter.py`（it≥2 不带 payload 权重 / 首轮带 /
kind=iter 发布端守卫 / opt-only tar 落位）· `hub/smoke_loopback.py`（第 2 轮起 `blob_hits ≥ 2`、
`weights_src == "cache"`、`weights_bytes == 0`、`blob_miss_bytes == 0`、回传 tar 里无 `model.pt`）·
`bash tools/githook/nn-python-gate.sh`（2298 passed）· `bun run check`（2144 pass / 0 fail）·
`bun run freeze:check`（God-AI 确定性签名不变）。

**E5 实测（2026-09-24，本机闭环 `smoke_loopback --rounds 2`）**：稳态轮 `blob_hits=2`（opt+init）·
`weights_src=cache` · `weights_bytes=0` · `blob_miss_bytes=0`（首轮 `weights_src=payload`）；
回传 tar 成员 = `{opt.pt}`，`model.pt` 不再出现。同产物反事实（`tmp/optdiet-e5-shape.py`，
用 `_ppo_save` 重造同一份权重）：旧形状 result **1,033,096** → 新形状 **770,306** =
**−262,790 B（−25.4%）**，new 侧与实测 `result_bytes=771,084` 逐字节吻合。

### 未决（需用户另裁，不是本项的缺口）

① `opt.pt` 的 Adam m/v 降精度（bf16 再 −115 KB、fp16 再 −180 KB；实测 `cos(m/√v) = 0.999998`）——
与本项互斥且是新数值臂（需 DECISIONS + 60-seed `hard` 配对基线）；② `blob_cache` 上限/清理
（全仓无 quota，本项使它每轮 +973 KB）；③ 状态回传降频（每 N 轮才落 hub，代价是换机耐久窗口变宽）；
④ `course_cache`（本项结论：**不需要它**——权重与 opt 的缓存命中同源同寿命，`blob_cache/<sha>` 已吃下）。

---
## §39 bulk 让路账「一次传输一行」：逐次打点 = 刷屏（2026-09-24）

> ★ **2026-10-06 续（用户指令「删除云机 worker 刷屏 log」）**：本节落地的「让路合计」行**已退役**——
> 它虽已是「一次传输一行」，仍是**每 job 必然多出来**的一行（云机 cell 输出就是被这类行占满的）。
> `slot()` 不再打它；`_yield_cur` **保留**（S2 累计上限 `yield_total_budget_sec` 的输入，
> `test_yield_total_is_capped_per_transfer` 仍在钉）；每 job 的 `yield=` 读数在 wire 行。
> 原判据用例 `test_yield_log_is_one_line_per_transfer` 随行删除（文件里留退役注记）。
> 决策 → `DECISIONS.md` §2026-10-06-goalnn-cloud-worker-log-diet。

现场（用户贴的 worker 日志）：一次 payload 下载里
`bulk 让路 X.Xs（控制面在途；单次预算 ≤ 5s）` 连打 **6 行**（4.0/1.5/1.0/1.5/1.0/0.5s），
把真正要看的两行（`blob opt 下载中 …` / `准备完成 …`）埋在中间。

**为什么逐次打点是纯噪声**：让路本来就是**分片间隙反复发生**的（`_read_body` 每分片调一次
`pace`），而每 job 的 wire 行里已经有 `yield=<n>` 的合计 ⇒ 单次让路那几行零信息增量。

**改法**：让路账记在**所属 slot**（= 一次传输）上（`BulkScheduler._yield_cur`），
`pause_if_needed` 只累加、不打印；`slot()` 退出时（含异常 / P2 被抢占退出）合并成一行：

```
bulk payload: 让路合计 9.5s / 6 次（控制面在途；单次预算 ≤ 5s）
```

`stats()` 的 `yield_count` / `yield_sec`（**步数**口径，wire 行在用）**不动** —— 只动日志。
判据：`tests/remote/test_bulk_sched.py::test_yield_log_is_one_line_per_transfer`（同场景旧实现打 3 行 ⇒ 改前红）。

---
## §38 job 身份跨课程碰撞：幂等键纳入课程 + 归属唯一化 + 发布端守卫（2026-09-24）

用户 2026-09-24 报障「双课程并行，调度请求 409」。根因**不在传输层**，而在 **job 身份**：
`x20-dodge-l1` 与 `x20-dodge-l3` 发布出了**同一个 `job_id`**，而 hub 的 per-job 路由取
「第一个匹配」⇒ 两个训练轮读到**同一份结果**（静默污染，且自持循环）。
plan：`plan/job-identity-collision.plan.md`（含一次独立评审的 M1–M5 修订记录）。

### 现场五条实测

① **两门课发布了同一个 job_id**：`tmp/x20-dodge-{l1,l3}/remote-jobs/` 下三轮成对出现
`2bf293c29f33c561`(it1)、`d275349b46463d3f`(it2)、`8effb3be5adc8448`(it3)。

② **两份 manifest 只差课程身份**：`course_fp`/`corpus_fp`/`payload_sha256`/`course`/`reward_formula`
全不同，而 **`runId`/`it`/`init_weights_fp`/`data_fp` 逐字相同**。四个分量为什么全同：

- `runId` 是**进程级**（`trainer/dispatch_queue.py::RUN_ID`）——单 hub 多课程（`--serve` 共享 trainer）后两门课同源；
- `init_weights_fp`：两门课同一份 warm-start；
- `data_fp`：只哈希 `(shard 目录名, wver, stage, seed)`，而 per-stage seed 与课程无关；
- `it`：同一轮。

③ **结果/租约在两份副本间交替落位**（哪一门课的目录先存在，`course_of` 就先记住谁）。

④ **409 = `held`**：peek 列出 l3 的那份 → claim 被首匹配路由到 **l1** 的那份 → 它此刻
`_claimed` 尚在、租约活着、`expected_epoch` 相同 ⇒ `_claim_locked` 命中 `held`（`:655-661`）
⇒ `_post_claim` 回 409。优先级视图不拦是因为 `_facts_locked(exclude_worker=自己)` 把**自己的**
痕迹排除了。**不是** frozen、**不是** stale_holder/避让、**不是** hub 崩/隧道 —— worker 那句
「hub 异常，请检查 hub 进程与隧道」只是 `_warn_non_200` 对**所有非 200** 的兜底文案。

⑤ **比 409 严重**：`verify_and_land` 的三重校验比的正是幂等键的那三个分量（两边天然相等 ⇒
静默通过），而**训练侧的读路径也走同一个首匹配**（`wait_job` → `GET /jobs/{id}/result` →
`_job_dir` → `course_of`）⇒ **两个 trainer 拿到同一份 `result.json`**，各自落进自己的
`args.out`（两课 `ppo_ckpt_remote.tar` / `weights.json` 逐字节相同）。
且这是**自持循环**：污染让两课 `init_weights_fp` 持续相同 ⇒ 下一轮 key 又撞，不会自愈。

### 根因（一句话）

`idempotency_key = (runId, it, init_weights_fp, data_fp)` **不含课程**，而归属解析
（`course_of`）在**读写两条路径**上都是「取第一个匹配」—— id 撞了以后，路由**没有能力**分辨，
也不**吭声**。

### 决定（三层，各自可独立回退）

**L1 幂等键纳入课程身份**（`protocol.idempotency_key`）：

```python
idempotency_key = (runId, course_fp, it, init_weights_fp, data_fp)
```

用 `course_fp`（课程 jsonc 的 sha256）而不是课程名/hub 课程键：它是 manifest **必填**字段，
且在同一进程内**恒定**（课程字节装载时冻结 —— `biz/config.py` 落 `args.course_frozen_bytes`，
发布腿用的正是冻结字节）⇒ mid-run 热加载编辑不换 job id、不产生孤儿。
⚠ 它是**文件血缘**哈希，不是语料身份（那是 `corpus_fp`），也不等于 hub 的课程键
（`<discover-root>/<目录名>`，= 课程文件 stem）；**只做键分量，不做路由键**。

**L1' 归属唯一化**（`hub_server.course_of`）：≥2 门课都认识同一个 jid ⇒ 返回 `None`
（404 `unknown`）+ 打一行「身份歧义」+ 进 `/admin/queue` 的 `ambiguous_jids`；
歧义**绝不**进 `_locate_cache`（一次歧义会变成永久归属）。
原「取第一个匹配」正是事故的静默通道 —— 改成「唯一才认」后，代价是**响亮失败**
（job 作用域入口 404、训练轮等到超时），收益是**绝不污染**。方向是刻意选的。

**L3 发布端守卫**（`protocol.collision_rows` + `hub_client.publish_job`）：
判据 = 「**完整幂等键**相同 且 落在**别的 store**」⇒ `HubClientError` 拒发，
位置在 `job_id` 算完之后、**任何写盘之前**（连 `.extra_tmp` 都不建）。
`course_fp` 进键之后正常发布撞不出来 ⇒ 这是**哨兵**：手写 manifest / 回灌历史 job /
跨 hub 搬目录等旁路一旦造出同身份，必须在发布那一刻响亮。
★ 判据**不是**「四分量相同且 `course_fp` 不同」——那正是本事故的配置，而它在 L1 之后是
**合法**的（两门课各有各的 id）；拿它当判据会把已经修好的场景全部拒掉。

**L4 原因可读**（`worker._warn_non_200` + hub 侧 `_log_reject`）：409 文案从「hub 异常」
改成「调度面拒绝（被持有/冻结/归属歧义）——**不是** hub 故障」，并把 hub 响应体里的
`error`（`claim 被拒: held (…)`）与 jid 打进同一行；hub 侧对每次 claim/result 拒绝留一行
`job=… course=… worker=… status=… reason=…`（按 `(jid,status)` 60s 节流）。

### 判据（测试）

| 位置 | 用例 | 压什么 |
|---|---|---|
| `tests/remote/test_job_identity_collision.py` | `test_job_id_differs_across_courses_same_key_components` | L1：异课程 ⇒ 异 id |
| 同上 | `test_old_key_formula_still_collides`（测试内**独立重实现**旧 4 分量公式） | 把 bug 焊成回归锚 |
| 同上 | `test_collision_rows_flags_only_other_store` | 守卫判据（异 store 命中；同 store/异键不命中） |
| 同上 | `test_publish_refuses_cross_store_identity` | 拒发且**不落任何文件、不记账本** |
| 同上 | `test_publish_allows_same_components_different_course_fp` | **事故配置必须放行**（守卫不误伤） |
| 同上 | `test_publish_twice_in_same_store_is_still_idempotent` | 幂等语义不变 |
| 同上 | `test_ambiguous_job_id_is_refused_not_guessed` / `test_queue_state_reports_ambiguous_jids` / `test_single_course_legacy_semantics_unchanged` | L1'（拒答 / 可见 / 单课程旧语义逐字不变） |
| 同上 | `test_claim_reject_reason_is_logged` / `test_warn_non_200_still_calls_5xx_a_hub_fault` | L4（409 ≠ hub 异常；5xx 仍是） |
| `e2e/test_multi_course_single_hub_e2e.py` | 夹具改成「两课刻意同 `runId`/`it`/`init_weights_fp`/`data_fp`，只差 `course_fp`」+ 假 PPO 把 `course_fp` 烙进权重 | 端到端：id 不同 · 目录集合不相交 · **两课权重两两不同**（串课回归） |

### 成本实测（E0，真语料）

真 `tmp/`：131 个目录 / 82 份 job `manifest.json`。`collision_rows` 全量 `json.loads`
= **399ms/次**（manifest 含内联 `opt_init`/`course` 全文，很大）⇒ 加一道**快速闸**：
「job 目录名 **就是** `job_id`」（`course_of` 的归属证据用的同一条不变量）⇒ 只有同名目录
才可能是冲突，**不必读任何文件**。加闸后 **14ms/次**（一次 glob + 至多 1 次读取）。
发布是每轮一次，故可接受；超阈值再谈索引。

### 被否决 / 不做

- **带 `course` 参数的逐端点迁移（一稿的 L2）**：要给 17 个 job 作用域端点加形参（GET
  `payload|ts_code|code|blob|status|result|resume|bc-metrics` + POST
  `heartbeat|claim|start|ready|abandon|release|fail|result|epoch`）外加 worker 全链路与 push 腿。
  L1 落地后 id 已按 store 唯一、L1' 又堵死了唯一的静默通道 ⇒ 边际收益只剩「显式意图」，
  不值得那 17 处半套迁移的第二事实源风险。重开条件：出现新的 id 碰撞源，或需要「同 id 跨课程共存」。
- **把 `course_fp` 纳入 `data_fp`**：能堵「同局不同课程」，但会改所有 `data_fp` ⇒ 波及 D12 验收 /
  `iter_expected_data_fp` / 离线包与锚点，需要单独 plan。
- **用 hub 课程键（目录名/stem）当键分量**：更贴路由命名空间，但要新增 manifest 字段 +
  第二个派生点（`Path(job_root).parent.name`），违反「判据唯一」；且 `course_fp` 已能分开本事故。
- **`job_seed` 纳入课程**：现在两门课同 seed ⇒ 同一 minibatch 顺序（数据不同，不构成 bug）；
  改它 = 换数值，与修复分开裁。
- **`verify_and_land` 加比 `payload_sha256`**：三重校验是 D12 契约，动它要过 D12 评审。

### 运维（迁移）

现场**换 runId 重跑**（`--serve` 重启即换）即可 —— 旧 `remote-jobs/*` 由轮转/清理自然清掉，
本次污染的 it1–it3 本来就不可用。顺手清 `tmp/<课>/{it*,remote-jobs,training_log.jsonl}`
可让 `ambiguous_jids` 立刻归零（不清也能跑，只是观测面会亮着旧残影）。
**注意**：旧代码的 trainer + 新 hub 这个窗口里，旧的碰撞 job 会因归属歧义一律 404
（`wait_job` 把它当 pending 等到超时才响亮报错，25min）——不污染，但别把它当新故障。

---
## §37 缺 bun 在**零下载**时就拒单：能力自检前移到 payload/code/ts_code 之前（2026-09-24）

用户 2026-09-24 报障链的云机一端：节点上没 bun 时，worker 仍然把
**payload 296KB/2.5s + code.zip 1.58MB/6.1s + ts_code.zip 1.55MB/4.5s** 三件全下完（合计
**3.42MB / 12.1s**，worker 日志自己的 `合计=` 行），才在 `run_iter_rollout` 里由
`resolve_bun` 发现没 bun ⇒ `REJECTED`。全是白传。

### 为什么能提前（不变量）

`run_job` 拿到的 `job["manifest"]` 在**认领响应里就完整可用**（`normalize_manifest` 之后
`rollout.bun` 必有值，缺省 `"bun"`，见 `protocol.py::ROLLOUT_SPEC_DEFAULTS`）；payload / code /
ts_code **三件都是之后才下载的**。所以判定不需要任何字节。

### 决定（plan/train-mode-hot-switch.plan.md L3.2）

```python
# 结果复用块（_result.json 命中 ⇒ 纯重传）之后、payload 下载之前
if str(manifest["kind"]) in ("iter", "run") and not echo:
    resolve_bun(str((manifest.get("rollout") or {}).get("bun") or ""))
```

四条判据都必须写进测试（`nn-training/tests/remote/test_worker_bun_precheck.py`）：

| # | 判据 | 为什么 |
|---|---|---|
| ① | `kind in (iter, run)` ∧ 无 bun ⇒ `ProtocolError` **且零下载** | 这就是本项的全部价值；实测口径 **0 字节 / <0.1s** |
| ② | `echo=True` 豁免 | echo 只验传输链，kind 分叉里整个跳过 rollout |
| ③ | `kind=ppo` 豁免 | 只有「节点自己跑 rollout」才需要 bun（本机采样 + 云机只算 PPO 不需要） |
| ④ | **位置**：`_result.json` 命中时即使没 bun 也照旧重传 | 纯重传不需要 bun；放在复用块之前会误拒「已算完、只差回传」的 job |

### 不动分类（只是前移）

失败类型与原来**一模一样**（`resolve_bun` 抛 `ProtocolError`）：`worker_loop` 的
`except ProtocolError` 分支本来就写着「确定性拒绝（commit 不符/模式不符/**节点能力缺失如 bun 装不上**）
不重试」⇒ hub 落终局 failed、训练侧 `JobFailedError` 停腿。本项只把同一判定从 3.42MB 之后
挪到 0 字节处，**不新建**异常类、不改重试策略。

### 另一条腿（同一报障的配置端）

「切回在线后仍然派 `kind=run`」的根因在**控制台那颗开关只翻了半场**（本机配置没改）⇒
`docs/nn/console.md §15`。两件合起来才是完整的修法：配置端不再派 `run`；真派了 `run` 而无 bun 时
也不再白传 3.42MB。

---
## §36 hub 的课程发现：写动作也该触发一次真扫（回灌跑在发现之前 = 静默失配）（2026-09-23）

用户 2026-09-23 报障：新开的三个离线课里，`x20-demo-mix` 在 hub 里**不是** offline（而另两个
是），于是控制台把那门课当在线课渲染（课程区「在训」、顶栏没有离线态、操作列给「切离线」），
而操作员以为自己开的是离线课。

### 根因（hub 日志实锤）：发现是**顺带**跑在读路径上的，而回灌跑在它之前

```
[hub-server] courses=0 [] … listening on 0.0.0.0:8787 courses=[]      ← hub 起来时课程表是空的
[20:28:46] POST /admin/courses?course=x20-…&mode=offline × 9 → 400    ← 控制台回灌九条意图，全被拒
[20:28:47] GET /admin/queue → 200                                     ← 这次**读**才触发 discover()
[hub-server] discovered courses: x20-demo-mix, x20-firstkill, x20-terminal
```

两处缺陷叠在一起：

1. `set_mode` 只查 `self._stores`（已登记课程），而 `discover()` 只在 `claim_next` / `queue_state`
   这些**读**路径里被顺带调用（且有 `DISCOVER_SCAN_MIN_SEC` 间隔闸）⇒ 谁先读谁决定课程表；
   回灌跑在第一次读之前 ⇒ **刚起 hub 的那一轮回灌必然全 400**。
2. 控制台那侧的回灌是**单发**（带重试的 `pushHubMode` 只有「开课」那条路在用）⇒ 三个课各自靠
   开课时的 3×2s 重试去赌发现时机，**恰有一门输掉**（最后一次重试 20:29:46、发现也 20:29:46）。

### 修法

* **hub（本次）**：`POST /admin/courses` 在「课不在表里」时按需 `discover(force=True)`
  （`force` 跳过 `DISCOVER_SCAN_MIN_SEC` 间隔闸）再试一次。指名一门课的**写**动作有资格要求一次真扫；
  模式非法不扫盘（直接 400），真不存在的课仍 400 且不改变课程表。
* **控制台（本次）**：`restoreCourseModes` 每课有界重试（3×2s），**只对「需要合法 course」这一类**
  错误重试（hub 连不上不重试——白等只让「起 hub」变慢）。全文 → `docs/nn/console.md §14`。

### 门禁

`nn-training`：`tests/hub/test_multi_course_hub.py::test_mode_post_discovers_the_course_on_demand`
（刚建目录、间隔闸未过期时，一条 mode POST 必须接住；`ghost` 课仍 400 且不改变课程表；非法模式不扫盘）；
`dashboard`：`tests/course-mode.test.ts` 两例（重试成功 / 连不上不重试）。

### 未决 / 口径

* hub 那份课程表**仍是唯一权威**（它是事实源，控制台那份是**意图**）；本次只让写动作能触发发现，
  不顺带改「谁决定在训」的判据。
* 已失配的那一门课**不会自愈**：意图只在「起 hub」那一步回灌 ⇒ 手工口 = 在该行点一次
  「切离线/恢复在线」（幂等），或点「hubServer」让它重灌全部意图；矩阵/pill 的「意图未生效」
  徽标就是为了让这种失配**看得见**（`docs/nn/console.md §14`）。

---

## §35 云腿评估读数的 summary 也要并（`eval_summary` 是控制台/门判唯一认的键）（2026-09-23）

用户 2026-09-23 实测：`x20-demo-mix` 云腿 **it50–110、每 5 轮 400 局、`node=cloud`** 的读数
全在课程账本里（`wver` 逐轮不同、轨迹连贯），**控制台却一栏都不显示**。

### 根因：两条腿都只并逐局行，而读方只认 summary

`worker/eval_local.merge_eval_rows`（人工导入腿）与 `hub.server.merge_eval_rows`（实时补传腿）
都只并 `event:"eval"` 逐局行，把 `event:"eval_summary"` **丢掉**；而读方一律只建 summary：

| 读方 | 建条目/行的条件 |
|---|---|
| `dashboard/src/server/iters.ts::readEvalSummaries`（指标表 eval 列、配对基准、`davgTicks` 等衍生列） | `r.event === 'eval_summary'` |
| `iters.ts::readEvalGames`（eval 弹窗） | 先找 summary 的最大 iter，再取该 `(iter,wver)` 的逐局行 |
| `stack/kickstart-receipt.ts`（开课回执基线对照） | 同 |
| `biz/gate_check.py::read_trend_rows`（门判据趋势） | 同 |

丢 summary 的原始依据是「summary 由课程侧按合并后的台账重算」。**对纯云腿这条退路不存在**
——全程没有本地循环（下一轮 PPO 在云上跑），没人替它算 ⇒ 数据在账本里、读数在屏幕上为零。

### 修法：云机自己那份 summary 一并并进去（单调）

* `worker/eval_local`：新增 `eval_summary_key` / `read_eval_summary_rows` / `append_eval_summaries`；
  `merge_eval_rows` 改为返回 `(逐局行数, summary 行数)`。
* **单调规则**：只在该 `(iter, wver)` 尚无 summary、或新来的 `games` **更多**时追加
  （断点续跑「先部分 200 局、后补齐 400 局」要能升级）；后到的旧 summary 一律不覆盖新的。
  读方「同 iter 多条取最后一条」⇒ 有效读数就是补齐后的那一份；重投/重导幂等。
* **补传体补上 summary**：`OfflineDeliverer._eval_rows_for` 原只发逐局行（上界 400 条）⇒ 现在
  连本轮的 summary 行一起发（每个 `(iter,wver)` 至多一行，不占上界）。这正是既有「评估落账后
  重投一次」那条路（`on_round_done` → `submit_eval_round`）该带的东西。
* **报告/日志分两类计数**：导入回执新增 `eval_summaries` 键，hub 端点打
  `eval rows +N / summary +M`——少一类时能一眼看出（否则又是「看着导入了、实际表里没数」）。

### 为什么不改成「读方从逐局行合成 summary」

读方合成 = 在两处（TS 视图、Python 门）各写一套聚合口径，与 `settle_eval_summary` 三足鼎立
——口径一分为二正是 §10/§12 治的那个病。把云机**同一份实现**（它自己就调
`settle_eval_summary`）算出的 summary 搬回账本，才是「同一份读数」。

**验证**：`tests/worker/test_eval_ledger_merge.py`（单调/幂等/坏行不抛/两类计数）、
`tests/hub/test_offline_resume_anchor.py`（端到端补传：summary 落账 + 重投幂等）、
`tests/remote/test_offline_eval_wiring.py`（体里带 summary + 导入腿并两类）、
`tests/remote/test_offline_eval_cloud.py`（`_eval_rows_for` 只带本轮、不带 B/C 与别轮）、
`tests/remote/test_deliver_zip.py`（包里的 summary 落到课程账本）。

**存量数据**：已并过但无 summary 的旧轮（如那份 it50–110）**只能重导一遍产物 zip** 才能补上
（重导对逐局行幂等、对 summary 是新增）；数据目录已删则不可补（本轮修复只对未来生效）。

---
## §34 回传轮的课程侧三处落位：交付镜像 / 活动权重 / 权重归档（2026-09-23）

用户 2026-09-23 实测（`x20-demo-mix` seg-2，it49–124）：产物**都在盘上**
（`<traj>/remote-jobs/offline/<run>/it-NNN/{weights,opt,row}` —— 77 轮，含 opt），但

| # | 现象 | 机制 | 影响 |
|---|---|---|---|
| ① | seg-2 不在 `deliver/` | `deliver/` 只有人工导入写 | 两段分居两棵树，找东西要翻两处 |
| ② | `<traj>/weights.json` 停在 `11ac6161…` | 推进它的只有本机循环的「发布→等结果→落位」；回传腿只写自己的 `offline/` 树 | 该指纹 = 这个 run 的 **it0**（init）⇒ 段期间「活动权重」是假的（`eval_replays_once` 兜底、本机续跑、控制台显示都读它） |
| ③ | `nn-training/weights/<课>/` 零轮 | 归档只在**本机循环**每轮 `_export_weights → backup_weights` | 控制台 evalA 的 iter 选择器只扫那个目录 ⇒ **回传段的任何一轮都选不到**（唯一真正的「没落盘」） |

### 落位（`hub_server._land_offline_round_extras`，新回传轮自动做）

全部 **best-effort**：回传的主价值是权重到岸（调用方已三校验地落定），这三处失败只记一行，
不把一轮合法回传判负。

* **①交付镜像** `<traj>/deliver/<run>/it-NNN/{weights,opt,row}` —— 与导入腿同路径同文件名
  ⇒ 两腿同构（幂等：已存在不重写）。
* **②活动权重** `<traj>/weights.json` —— 判据是**课程账本**：`_ledger_has_newer_iter(it)` 看有没有
  `iteration.iter` / `offline_artifact.it` **大于 `it`**。为什么是账本：它**两条腿都写**（本机循环
  每轮写 `iteration`，回传腿经 `_land_round_metrics` 也写）⇒ 「课程已知的最新轮」是两腿合用的
  单一判据，不需要额外 sidecar，也不会出现「另一条腿推进了我不知道」。
  * 只认那两种事件：`job_pending`/`job_cancelled` 也带 `it`，但它们说的是**某台机器上的一个 job**
    （发了还没落权重）⇒ 拿它们当判据会让「发了又取消的更大 it」永久挡住推进。
  * 账本**不存在**（新课程）⇒ 判「没有更新轮」（否则新课第一轮永远不推进）；存在却读不到 ⇒
    保守不写。
* **③归档** `<归档根>/<课>/<prefix>.it<N>.<时间戳>.json`（复用 `biz.archive.backup_weights`）。
  `prefix`/`dir` 从 `curricula/<课>.jsonc` 读（与 `biz/config.py`、dashboard 同一份单一事实来源），
  缺配置才用「课名 + 归档根/<课>」兜底 —— 两种缺省（那边按 mode 前缀）混用会把不同课程的
  归档倒进同一目录。同一轮**已有归档即跳过**（否则补做/重跑堆积同轮副本）。

### 测试隔离（必须有，否则污染控制台）

归档根的开关做成 env：`BCITY_WEIGHTS_ARCHIVE_ROOT`（`_weights_archive_root()` **调用时读**）。
为什么不是只留可 patch 的模块常量：`e2e/test_offline_training_e2e.py` 拉的是**真 hub 子进程**，
patch 传不进去。三个碰补传的测试文件（`test_multi_course_hub` / `test_offline_deliver` /
那个 e2e）都加了 autouse fixture 指到 `tmp_path` —— 否则工装用例会往真
`nn-training/weights/` 撒 `<课>.it<N>.<时间戳>.json`，而控制台的 evalA 选择器会把它们当成
**真训练轮次**列出来。

### 历史轮补做：`hub/backfill_offline.py`（**尚未跑**）

新代码只对**未来**的轮生效，而实测那 77 轮已经落过了 ⇒ 一次性工具：每个三件齐全的已落地轮调
**同一个** `_land_offline_round_extras`（不复制第二份落位逻辑），按 it 升序（老段账本还没行时
靠「最后处理的是最大 it」）。幂等：第二遍 `archived=0`、盘上归档名集合不变。

```
bun dashboard/src/launch/cli.ts --script hub/backfill_offline.py -- \\
    --traj-root tmp --course x20-demo-mix
```

⚠ **跑它会推进 `weights.json` 到段尾（it124）** ⇒ 下次导出任务包的段起点从它来。若打算用新规则
（`T=49152` + mb 对齐，见 tpu-perf §8/§10）从 it0 重跑，就别跑（或只补镜像/归档）。**用户 2026-09-23
裁决：先不跑，只提交代码。**

**磁盘代价**：镜像会再存一份（每轮 ≈ weights 380KB + opt 890KB ≈ 1.3MB；一课 300 轮 ≈ 390MB）。
提交 `99a945d0`。

---
## §33 离线课运维四件套：hub 取包重试上限 / Kaggle 跳过 tailscale / 进度行每分钟一句 / 底部「中途取回」格（2026-09-23）

> 编号说明：`§32` 是本文件的「决策正文归档」节，进度节从 **§33** 起（新条目置顶、号大）。
> 四条都是用户 2026-09-23 的口径，全部落在 `remote/offline_boot.py` + `ipynb/battle.offline.ipynb`。

**① hub 取包重试上限 10 轮 → 转「等上传」模式**（`CFG.hub_tries`，0=不限）

- 旧行为：hub 候选每 `poll_sec`（缺省 15s）探活 + 取包，直到 `wait_pack_sec`（缺省 **30 分钟**）到点。
  hub 还没导出包时，这就是 30 分钟 × 上百轮的无意义请求与同样多的日志行，而云机会话是按时间计费的。
- 现行为：连试 `hub_tries`（缺省 `DEFAULT_HUB_TRIES` = 10）轮都没拿到 ⇒ **不再碰 hub**，
  转入「等上传」模式并响亮说明（去控制台「导出任务包」→ 上传；或写进 `CFG['task_zip']`；
  想让它自己再试就重跑本 cell）。上传那条路**一直在轮**（同一个循环），切模式不牺牲「人随手传上来」这条。
- **否决**：① 无上限重试（旧行为）——把预算花在不会成功的请求上；② 到点后靠人重跑整个 cell
  （人不在云机前时没人重跑）；③ 把上限合进 `wait_pack_sec`（语义混淆：一个是「等多久」，一个是「试几次」）。
  ④ 上限用 `cfg.get("hub_tries") or DEFAULT` 兜底 —— **本批实测踩到**：`0`（不限轮数）会被
  falsy-zero 吞成 10，判据必须 `is None`（`test_hub_tries_zero_means_no_cap` 盯着）。
- 落地：`_try_hubs()`（一轮只真取一次）+ `obtain_pack()` 的 `hub_parked`；
  测试 `test_hub_fetch_gives_up_after_the_cap_and_switches_to_upload`。
- 「起隧道」与「取包」**分开判**：上限只管取包；tailscale 仍只在「所有候选都够不着」时试一次。

**② Kaggle 上一律不起 tailscale（跳过全部 tailscale 步骤）**

- 背景：2026-09-16/17 两次事故（`DECISIONS §2026-09-16-kaggle-kernel-no-torch` /
  `§2026-09-17-kaggle-cred-before-proxy`）都出在「Kaggle 容器里做网络改造」这条路上：平台既不给
  NET_ADMIN 也换不得网络命名空间，而 userspace 引导会把进程代理改写成只转发 Tailscale IP
  ⇒ 平台 Secrets（公网 HTTPS）够不着、凭据读成空串 ⇒ `/code` 401 ⇒ 会话终结。
- 现行为：`is_kaggle()` 为真时 —— `ensure_tailscale()` **短路在函数第一行**（不是调用点：将来新增的
  调用点也绕不过），`hub_candidates()` **不给 tailnet 候选**（没隧道必然不通，留着只是每轮白等一个 8s 探活超时）。
- **否决**：① 只在调用点判（多一个调用点就漏一次）；② 让 `tailscale_boot.ensure()` 自己判
  （它必须在**动网络之前**就知道，而那时它已经改了代理环境）；③ 保留 tailnet 候选「试试看」。
- 落地：`is_kaggle()`（判据与 `remote/artifacts.py::is_kaggle` 同源 —— 本模块不能 import remote，
  所以抄一份并由 `test_is_kaggle_is_a_superset_of_the_artifacts_module` 对账「只许多认、不许漏认」）/
  `ensure_tailscale()` / `hub_candidates()`；测试 `test_kaggle_skips_tailscale_entirely`（连
  `_load_tailscale_boot` 都不许被调到）、`test_kaggle_drops_the_tailnet_candidate`、`test_colab_is_not_kaggle`。
  说明书（notebook markdown）同步写明「Kaggle 上 `HUB_IP` / `TS_AUTHKEY` 会被忽略」。

**③ 进度行按时间节流：每分钟一句**

- 用户看到的那行是 `[run] kind=iter rollout: 30/224 games settled (18s)`。旧口径**按局数**（每 10 局一句）：
  8 并发一轮 328 局 3 分钟 = 33 行；在线节点 220 并发时是每秒数行。这条线的成本只与**墙钟**有关 ⇒ 阀也拿墙钟量。
- 现行为：`game_watch.progress_due(done, total, now, last_at)`（`PROGRESS_LOG_SEC = 60.0`），
  **最后一句恒打**（那是「这一轮结束」的唯一落点）。两条 rollout 腿共用一份：`worker/iter_rollout.py`
  （节点/云机）与 `trainer/queue_local.py`（本机）；`ROLLOUT_LOG_EVERY`（按局数）随之退役 ——
  `test_rollout_progress_paths_use_the_shared_cadence` 扫源码防它回来。
- **否决**：① 保留按局数（快机器上等于没节流）；② 干脆删掉进度行（长轮次就完全没有「还活着」的信号）。

**④ 底部新增「中途取回」格：跑到一半也能把产物交回控制台**

- 场景：云机会话到点/被回收，而产物已经在盘上（`LATEST.zip` 每次 checkpoint 刷新；干净停机还写全量
  `artifacts.zip`）。缺的只是一个**能交回控制台的名字**：导入侧 `remote/deliver_zip.py` 用文件名
  `deliver-<课>.zip` **对账课程**（拿 A 课的权重去评 B 课，读数看起来完全正常，只有这道对账能拦）。
- 现行为：cell 调 `offline_boot.package_partial(cfg, log)` —— 逐门课找 `<work>/run` 下**最能代表
  当前进度**的包（`artifacts.zip` 优先，其次 `LATEST.zip`），复制成 `deliver-<课>.zip` 放进
  `download_dir`（Kaggle=`/kaggle/working`、Colab=`/content`），Colab 上直接触发 `files.download()`；
  只读 + 复制，不动产物、不训练、不碰网络；没有产物时**响亮说明是哪个目录空**（返回空列表，不抛）。
- **否决**：① 让用户自己解压 `LATEST.zip` 再改名（改名 = 把课程对账让给运气）；② 训练中途后台线程自动打包
  （单内核被训练 cell 占着跑不了第二格，且「什么时候想拿走」是人的判断）；③ 在 cell 里自己推导工作目录/包名
  （工作目录有两层规则——多课程再套一层课程名——抄一份必然漂；所以那部分留在
  `course_work_dir` / `package_partial`，cell 只做引导与本机下载）；④ 复用 `package_deliverable`
  （它只认 `artifacts.zip`，而跑到一半时那个文件还不存在）。
- 落地：`package_partial()` / `_partial_last_it()` / `PARTIAL_CANDIDATES`；notebook 第三格
  （`test_notebook_has_a_mid_run_package_cell` 钉「恰一格 + 不含引导调用 + 走 runtime」）；
  测试 `test_package_partial_*`（4 例，含用**真** `ArtifactStore` 造盘上那份 `LATEST.zip`）。

**验证与边界**

- 门禁：`bash tools/githook/nn-python-gate.sh` 绿（ruff + mypy + pytest）· 根 `bun run check` 绿。
- 未验证（诚实边界）：**没有真 Kaggle 会话**跑过 —— 判据与环境变量由单测对账，而「真机上能不能起隧道」
  本来就不再需要验（我们不再去起）；进度行的实际行数也没在真云机轮次里数过。
- 回退粒度：`CFG.hub_tries`（0 = 旧行为）· 进度行改回按局数（改一处，两条腿同时变）·
  尾部那格删掉不影响训练与交付（它是只读便利件）。

---
## §31 异步结果回传：把 `out` 从关键路径上摘下来（plan/transfer-scheduling P2.5，2026-09-22）

**为什么做**：双课程单 worker（最典型场景）下 A 的 rollout 与 B 的 PPO 交错填空 ⇒ **算力已满**，
再快只能把传输从关键路径上摘掉。现场账 `rollout/in/ppo/out = 45/15/50/25 s`（用户口径）：
云侧只感知 `in/ppo/out`，而 **`out` 25s 比 `in` 15s 还大**、改造前又全程压在关键路径上——
P2 预取只治 `in`，`out` 无人管。两者正交：命中让 `in`→0，`out` 不动。

**做了什么**

| 面 | 落地 |
|---|---|
| 新模块 | `remote/result_upload.py`：`ResultUploader`（有界队列 `depth=2` + 专用线程 + `drain`/`close` + 落定回调）；`sync` 模式逐字回旧行为 |
| worker 接线 | `submit` 入队即返回 → 主循环立刻领下一份；`_result_settled` 在**落定那一刻**才 `_wire_flush(wall_end=…)`；job 级 `uploaded` 标志决定 finally 收不收；整段主循环包 `try/finally` 收尾 drain；`--result-upload {async,sync}`（缺省 async） |
| 记账 | `_wire_flush(wall_end=)`：`wall` = **关键路径**（claim → 结果就绪），新增 `overlap=` 字段；`out` 秒数照报不抹 | 
| 读方 | `tools/wire_report.py`：`overlap=` 可选组（旧日志当 0）+ `out_overlap_sec` + 渲染「不占关键路径 / 仍压在关键路径上」 |
| 安全网 | 队列满 / 入队超时 / 上传器已收尾 ⇒ **退回同步**（绝不丢）；失败落带 jid 的 `★` 行 + 收尾汇总；`--once` 先 drain 再判成败（H8 不退让） |

**验证**：`tests/remote/test_async_result_upload.py`（18 例）——核心是 **A/B 次序**（async 下第二份 job
开算早于第一份回传结束；sync 基线必须晚于，否则用例是空转），另有「退出必 drain」（用事件闸住上传，
确定性可判，不赌调度）「队列满退同步不丢」「失败响亮」「每 job 恰好一行阶段账」「取消路径照旧收账」。
**8 刀改坏必红全红**（submit 恒同步 / close 不等落定 / 队列满丢结果 / 失败不响亮 / 忘传 wall_end /
finally 无条件收账 / --once 不等落定 / 读方不认 overlap）。nn 门禁 ruff+mypy+pytest
**2051 passed / 3 skipped**；根 `bun run check` 2122 例 0 fail。

**未做（明确入口）**：`out` 的**减重**（minimize-payload：让那 25s 本身变小）——与 P2.5 正交，
两者都做才是全量收益。**P0.5 的实机数字**仍待现场（见 §29/§30）。

---

---

## §30 竞速退役 + 控制台同批 + push 腿：P3 落地（plan/transfer-scheduling，2026-09-22）

**起因**：§28/§29 把取活换到 `peek → priority → claim`、把传输拆成 bulk 单通道之后，**旧**的
竞速广播判定（§2026-09-17）仍与新的优先级表并存——两套调度语义同时在跑。本批一次性删干净
（plan §2.8「不留兼容短语」），并把 push 腿拉到同一张表上。

**改了什么（判据看函数名）**
- `common/protocol.py`：删 `RACE_MODE_*` / `race_decision` / `parse_hub_scope` / `HUB_SCOPE_HEADER`；
  `RACE_WORKER_WINDOW_SEC` → **`WORKER_SEEN_WINDOW_SEC`**（窗口本身还有用：登记表）。
- `hub/server.py`：删 `race_mode/race_active/set_race_mode/race_state/clear_workers`、
  `GET|POST /admin/race`、`--race`、`/jobs/next`；`claim_next`/`claim(race=)` 的 race 分支删除。
  **保留** `claim(mode="backup")` 机制与 `_backup_authorized`（删判定不删机制，R1-1）。
- `remote/worker.py`：`poll_job` 整函数删除（取活只剩 `acquire_job`）；`--poll` 多值退化；
  `/jobs/next` 的发送点删除。
- `remote/push_dispatch.py`（R1-7）：同一张优先级表（`_priority_of_course`）、**1 主 + N 备份**
  （`backups_per_course` 缺省 1；备份无租约、槽位键 `f"{jid}#b{n}"`）、派发后 `hub.start_job`
  打 `computing_at`（否则掉队救援在 push 腿永久沉默）、landed 时 `_cancel_others` 推取消帧
  （推不到 ⇒ 让它跑完 + 409 丢弃，**不算失败**）。
- `dashboard/src/**`（R2-1，**同批**否则 hub 起不来）：去 `--race` 透传 / `RaceMode` / `raceActive`
  渲染，删 `tests/hub-server-race-arg.test.ts`；连注释里也不再出现退役面名。
- 测试侧：`tests/helpers/hub_poll.py`（新面拼回**与旧面逐字段同形**的返回值，10 个登录点机械替换，
  不各写十份会各自漂的实现）；`tests/helpers/push_worker.py` + `tests/conftest.py::worker_factory`
  （假 push worker 搬进 helper/conftest——跨测试文件 `from tests.test_a import fixture` 会撞
  ruff `F811`，因为夹具名遮蔽模块级 import）。

**门禁（常驻）**：`test_priority_schedule.py::test_race_judgment_has_no_production_path`（判定零命中）·
`test_jobs_next_retired.py`（真 HTTP 404 + 生产零命中）· `test_scope_unrelated_race.py`（R1-10 负向：
eval 侧长尾竞速**没有**被误删）· `test_push_priority_dispatch.py`（6）· `test_pause_budget.py`（4）。

**改坏必红自查（五刀）**：① 生产里加回 `/jobs/next` 兼容别名；② 竞速判定改名加回；③ 备份副本改走
租约；④ push 备份上限改 2；⑤ `peek` 不再登记 worker（避让链端到端用例）——五刀全红。

**踩到的坑**
- **跨测试文件 import 夹具 = ruff F811**：pytest 允许 `from tests.test_a import worker_factory`，
  但参数名遮蔽模块级 import，ruff 判「redefinition of unused」。正解是把夹具放进 `conftest.py`
  （无需 import 即全局可见）+ 实现搬 `tests/helpers/`，而不是加 `noqa`。
- **`_POLL_WARN_AT` 随 `poll_job` 一起被删**：它是 `_warn_non_200` 的节流表，与取活面无关——
  「整函数删除」时要清点的是**函数体引用的模块级名字**，不是函数名本身。
- **注释也算「删除清单命中」**：控制台 7 处 prose 注释还在写 `/jobs/next`（讲「取活面不看课程」的
  历史理由）。删除清单的 grep 若把控制台算进范围，注释必须一起改词——否则「零命中」是自欺。

**一处改名（R2-10d 对齐）**：让路预算 `BULK_YIELD_BUDGET_SEC` → **`PAUSE_BUDGET_SEC`**（与 plan
`docs/nn/legacy.md` §6 #5 同名；§29 里写的是旧名），安全裕度断言从 `test_bulk_sched.py` 拆到 plan 点名的
`tests/remote/test_pause_budget.py`，并改为引用 hub 的 `SEND_TIMEOUT_SEC` 常量（原先写死 60.0）。

**未完成（不是已交付）**：P0.5 的**实机数字**（阶段账 `in/out/ppo/wall` 占比、`p90` 取消延迟）
——需一次云-hub-LAN 会话跑 `tools/wire_report.py`；在那之前 P2 预取的收益结论不成立，可用
`--prefetch-depth 0` 关闭。

---

---

## §29 传输 QoS + 阶段账 + 软持有预取：P0 / P0.5（仪器）/ P2 落地（plan/transfer-scheduling，2026-09-22）

**起因**：§28 只交付了 pull 线的取活换面；本批补上「传输那半场」——bulk 单通道、控制面旁路、
预取把下载叠到上一个 job 的 PPO 上，以及判 P2 盈亏所必需的阶段账。

**改了什么（判据看函数名）**
- `remote/bulk_sched.py`（新）：`BulkScheduler.slot`（**唯一** bulk 入口，任意并发下 `inflight≤1`）、
  `pace`（分片间隙让路 + P2 抢占检查）、`pause_if_needed`（单次预算 `BULK_YIELD_BUDGET_SEC=5s`，
  上界 = min(worker `BODY_IDLE_TIMEOUT_SEC`=45s, hub `SEND_TIMEOUT_SEC`=60s)——**两个都写进注释**）、
  `control_path`（按**路径**分流：`/payload` `/result` `/code` `/ts_code` `/blob` 才是 bulk）、
  `BulkPreemptError`（P2 被挤走 = 丢半截重下，**不**算失败）。
- `remote/worker.py`：`_request` 按 `control_path` 标记控制面（控制面**不进**队列；`urllib` 每请求
  新连接 = 独立 socket）；`_read_body(pace=…)` 每分片查一次让路；`post_result` 占 **P1** 槽
  （不被抢断、退避睡眠在槽外）；`download_*(bulk_prio=…)` 缺省 P1、预取传 P2。
- **阶段账（P0.5 仪器）**：`_wire_start`（claim 起算 wall）+ `_wire_time(jid,"ppo",sec)` +
  `_wire_flush` 尾部 `phases in=…s out=…s ppo=…s other=…s wall=…s`；每 job 行另加
  `wait=<queue_wait_sec>/yield=<yield_count>/p0_p95=<p0_rt_ms>`。
- `remote/prefetch.py`（新）：`PrefetchStore`（无租约软持有；`work_dir/prefetch/<jid>/` 只存引用与
  摘要，字节同时落内容寻址 `blob_cache/<sha>`；预算 64MB 超限按 `updated_at` 丢最旧；存取双向 sha
  校验）+ `pick_candidates`（纯函数）。`worker.py::_prefetch_fill` 后台填充（候选 = `peek_jobs`，
  下载 = **P2**，与 `run_job` 重叠），命中经**现成的** `run_job(preloaded=…)` 零下载开算；
  `--prefetch-depth`（0 = 关）；`prefetch/` 进 `prune_job_dirs` 豁免名单。
- `tools/wire_report.py`：阶段占比表（`parse_phases` / `summarize_phases` / `render_phases`：
  总量占比 + 每 job p50/p90；`--json` 同步）。

**关键取舍（DECISIONS §2026-09-22-goalnn-bulk-single-channel · 全文 → 本文件 §32）**：让路**预算有界**（超 5s 会被 worker
自己的 45s 空闲判停/hub 60s 分片写超时判成停滞，而两个上界必须同时看）；P1 **不可抢断**（POST 大 body
没有安全 Range，抢断 = 整份白传）而 P2 **必须可弃**；预取**只走** `download_payload` 一条路（omit 协商
落在那里，另写整包 GET 会把 minimize-payload 的瘦身吹回去）；预取失败**永不**转
`ProtocolError`/`report_job_failure`。

**门禁**：`test_bulk_sched.py`（11）· `test_control_plane_bypass.py`（2，真 HTTP：bulk 在途时控制面
往返 <1s **且**量到并行）· `test_soft_hold_prefetch.py`（12）· `test_wire_report.py` 阶段账段（+5，
含**写方/读方格式一致性**用例——防「阶段表静默变空」）。七刀改坏必红已自查（门禁有效性）。
全量门禁：ruff + mypy + pytest `2050 passed / 3 skipped`（27s）。

**未做（下一步入口）**
1. **P0.5 的实机数字**：仪器与聚合口就绪，但本机没有真机 `wire` 日志可算 ⇒ 下一次云-hub-LAN 会话跑
   `python nn-training/tools/wire_report.py <worker 日志>`，把阶段表贴到 plan §1.1 下方。
   **在那之前 P2 的收益结论不成立**（机制可关：`--prefetch-depth 0`）。
2. **P3 竞速退役**（`/jobs/next` / race 判定 / `poll_job` / `hub_scope` / `--race` / `/admin/race`
   + 控制台同批改造 + push 腿 R1-7）：**本批未动**，两套仍并存且全绿。爆炸半径已清点（生产
   `hub_server.py` 83 处、`protocol.py` 15、`worker.py` 9；测试 `test_race_broadcast.py` 57 整文件删、
   `test_multi_course_hub.py` 50、`test_remote_ppo.py` 10、`test_poison_freeze.py` 9 + e2e 4 文件；
   控制台 `--race` argv 必须同批，否则 hub argparse 未识别即退出）⇒ 建议单开一批。

---

## §28 传输∥PPO 优先级调度面（pull 线取活换面）：P1/P1.5/P2 落地（plan/transfer-scheduling，2026-09-22）

**起因（用户指令）**：处理 `transfer-scheduling.review-R2.md` 的评审意见 → 自主开发/测试/审查/提交。
plan 的完整语义是「软持有预取 + 优先级调度 + landed 取消 + 传输 QoS + 取代 race broadcast」，
本次落地的是**其中依赖顺序最先可自洽交付的一段**：pull 线的**取活换面**。

**改了什么（判据看函数名）**
- `remote/worker.py`：`acquire_job`（取活三件套 = `peek_jobs` → `request_priority` → `claim_job`）、
  `job_started` / `job_ready` / `abandon_job` / `job_status` / `start_cancel_watcher`；`worker_loop`
  改走 `acquire_job`；`post_result(mode=…)` 把 backup 副本的 403 单列为**丢弃**；`run_job` 接
  `should_cancel` / `on_ppo_start`，取消点 = `ppo_update(on_epoch_done=…)` 的 epoch 边界 + 开算前预检。
- `hub/server.py`：`GET /jobs/peek` 与 `POST /jobs/{priority,claim,start,ready,abandon}`；
  `_JobStore.claim_outcome/_claim_locked`（唯一临界区）；`_claimed` / `_computing` / `_ready` /
  `_epoch` / `_backup_authorized`；`scheduling_facts` / `priority_for` / `start_job` / `set_ready` /
  `abandon_job`；`note_worker` 换源到 peek/priority 且 `hub_scope` 照旧上报（避让链输入不丢）。
- `common/protocol.py`：`job_priority`（§1.4 表纯函数：landed→none、ready→low、computing 超阈值→high、
  未超→medium、claim→medium、无人→highest）、`JobCancelledError`、`CLAIM_MODE_*` / `PRIORITY_*` /
  `STRAGGLER_SEC=180` / `JOB_CANCEL_POLL_SEC=1.5`。

**关键取舍（详见 DECISIONS §2026-09-22-goalnn-transfer-scheduling-pull · 全文 → 本文件 §32）**：备份副本**不 pop 原租约**
（只加 `_backup_authorized` 放行回传）——pop 会让原 worker 硬死后无租约可过期 ⇒ 毒包熔断失明；
`highest` 的唯一性闸与 claim 同临界区（epoch 只在 claim 一处校验）；掉队阈值只认 `computing_at`；
取消只认 `landed` 且必须是独立异常（不可落进 `ProtocolError`/`RetryableError`）。

**门禁**：`nn-training/tests/hub/test_priority_schedule.py` 17 例（纯函数五分支 / 两把时钟 / 备份租约 /
abandon 零 reclaim / highest 唯一性闸 / peek 无副作用 / 真实 HTTP 端到端 / 403 丢弃 / 取活三件套 /
取消环 / 源码级接线断言）；迁移 3 个既有文件到 `acquire_job`（`test_remote_hotswap.py` /
`test_worker_offline_cap.py` / `e2e/test_worker_queue.py`）。四刀改坏必红已自查（门禁有效性）。

**未做（下一步入口）**：P0 传输 QoS（控制面旁路 + bulk 单通道）、P0.5 基线（`T_in/T_out/T_ppo` 与
GPU 空转占比）、P2 的**预取半场**（`PrefetchQueue` + omit 协商）、P3 竞速退役（`/jobs/next` /
race 判定 / `poll_job` + 控制台同批改造 + push 腿 R1-7）。**本批不动** `/jobs/next`、`poll_job`
与 race 判定（两套并存，`test_race_broadcast.py` 仍绿），故 2026-09-17 的 race 条目尚未 supersede。

**门禁口径**：nn 侧 `bash tools/githook/nn-py-safe.sh -m pytest -q tests/ e2e/` —— 全绿，唯一红是
`tests/trainer/test_serve_wiring.py::test_course_args_match_run_rl_echo_config`（**既有环境失败**：本机
`nn-training/rl-config.json` 是未入库的机器本地配置，`course_args` 吃到机器侧覆盖而 oracle 不会；
⚠ 2026-10-02：止损块 `kickstart_burn`/`paired_kill` 已搬进 `curricula/*.jsonc` 随腿入库
（rl-config 那份的兼容回落读面当天第二刀已删净；DECISIONS §2026-10-02-goalnn-burn-rule-in-course-file ·
§2026-10-02-goalnn-burn-rule-cut2）；
已用「把三个文件还原成 HEAD 版本」在同一工作树上复现同一红，证明与本批无关）。

---

---

## §27 补传 400 的真因 / 导入后指标表看得见 / 引导模块每次刷新（2026-09-22）

用户 2026-09-22 问的四件事里剩下三件的收口（第一件＝单局看门狗，`docs/nn/runtime-opt.md` §8）。

### ① 「it1 产物回传失败，且失败后再也不回传」——真因在**取错了账本行**

现场：`补传 it1 体被拒（HTTP 400: 账本行与权重不符：行记 bff93df1… 实得 5f099e55…）——
本会话停用补传`。两个独立缺陷叠在一起：

* **取错行**：`OfflineDeliverer._row_for(it)` 从 `metrics.jsonl` 里返回**第一条**同 `it` 的行。
  而 `ArtifactStore.checkpoint` 是**追写**的：续跑/重开同一目录时同一个 `it` 会再落一行 ⇒
  拿上一会话的行去配这一会话的权重 ⇒ 指纹必然不符。现在：**新→旧扫描 + 只认 `weights_fp`
  与本轮字节相符的行**（与控制台「同 iter 取最后一条 = 最新对账结果」同一口径）；
  配不上就**宁可不发 row**（一个指错轮次的行比缺行危险得多），并记一行 WARN 把两个前缀并排。
* **一次内容拒收停用整条腿**：旧口径 `400/413 → 本会话停用补传` 是照抄 401/403 的反应。
  但两者代价不同：鉴权错每轮重试会把本 IP 封掉（hub D9 闭锁），内容错只毁**那一轮**。
  现在：400/413/422 → 记进会话内 `_rejected`（每个 it 只跳一次）→ **其余轮次照推**；
  401/403 仍然停用整条腿。`_post_artifact` 的返回值从 bool 改成 `"ok"/"skip"/"stop"`，
  三态各自对应「记已投递 / 跳过这轮继续 / 这一拍到此为止」——把「一轮的代价」与
  「整条腿的代价」在类型上分开。

### ② 导入产物后控制台「各轮指标表」一行不显——账本没并

那张表只读 `tmp/<课程>/training_log.jsonl` 的 `iteration` 事件（
`dashboard/src/server/api/state-view.ts` → `iters.readIterMetrics`）。导入只落了产物目录
（权重/优化器/`metrics.jsonl`）⇒ 权重可评估、末轮能评，但**表是空的**（用户实测）。
现在导入器把包内 `metrics.jsonl` 的逐轮行搬进课程账本（`deliver_zip._merge_carried_metric_rows`）：
只搬控制台真读的字段（`winRate/outcomes/samples/ticks/expectedGames/rollout_sec/ppo_sec/
steps/chunks/kl/policy/value/entropy/mean_ret`），带 `import_run_id` 来源标记，按 `it` 幂等
（账本已有一行就不写第二遍），失败只记一笔（导入的主价值是权重可评估）。
`expectedGames ← report.games` 是必要的：控制台用 `ticks / expectedGames` 算平均每局时长，
缺了它那一列恒为 0（看起来像「跑了零 tick」）。`dim_means`/`score_mean` 产物行里没有 ⇒
那些列**留空，不编数字**。控制台回执也加了一句「逐轮指标 +N 行」——最贵的失败是
「导进去了但表是空的」，它必须在上传后的第一眼就被看见。

### ③ 多课程写法没生效——是**引导模块缓存**在跑旧版

现场：`CFG.course` 给了三个课名，日志里却拼出 `['x20-demo-mix', ...]` 这种目录名，
且去找一个不存在的任务包。多课程解析本身早已随 `05691e72` 入库（`offline_boot.courses_of`
认字符串/列表/逗号分隔，串行跑完，`course_work_dir(multi=True)` 给每门课再套一层目录）；
真因是 notebook 的 `_load_boot` 旧策略「**有缓存先用缓存**」：同一个 kernel 里跑过一次旧
代码之后，之后每次 Run 都在跑那份旧的，而日志只打 branch（同分支看不出新旧）。
现在：每次会话先拉最新、`Path.replace` **原子替换**，拉不到才回落到缓存（并响亮说明用的是
上一份），并把**实际加载那份**的 `sha12` 打进日志。`tests/remote/test_offline_notebook.py` 钉住这四点
（旧策略的 `_branch.txt` 不得回潮）。

#### 复审（2026-09-22 晚）：为什么用户导入后还是空的 + 补上两列

用户报「导进去了但表还是空的」。实测现场（`tmp/x20-demo-mix/`）：

* 那次导入跑在 **19:28**（`deliver-import.log` 的时间戳），而本节的合并代码写在 **20:54**
  ——那次 `DELIVER_IMPORT_JSON` 里**根本没有 `metric_rows` 键**（旧代码的指纹）；
* 包内**有** `metrics.jsonl`（49 行）：不是打包漏了；
* 课程账本里当时 `iteration` 行 = **0** ⇒ 表当然一行不显。

用当前代码重跑同一条导入命令：`metric_rows: 49`，账本 49 行，并用**控制台自己的读方**
（`dashboard/src/server/iters.ts::readIterMetrics`）验证：49 行、winRate/kl/samples/
rolloutSec/ppoSec 均真实。⇒ 「重复导入」是支持的（同 run_id ⇒ `rmtree` + 原子改名重解，
新包胜；账本按 it 幂等合并），且不需要清目录重来。

同时把两列补齐：

* `expectedGames ← report.games`（否则控制台 `ticks/expectedGames` 恒 0）；
* **产物行现在带 `dimMeans`/`scoreStats`**（`remote/artifacts.metrics_row`，additive，~17 个
  float/轮）：本机账本行一直是带的（`worker/events` 读 `report.dimMeans/scoreStats`），而产物行
  只留摘要 ⇒ 导入的那条腿在 kills/accuracy/loot 与 score 列上恒空，同一张表两条腿列不可比。
  现在产物行带上、导入器按分层路径搬进账本。**旧包没有这两块** ⇒ 那几列仍留空（不写 0：
  「缺数据」与「真的零击杀」不是一回事）。

顺带坐实了 §27① 的根因：那个包的 `metrics.jsonl` 里**有两条 `it:1`**（`bff93df1…` ts=…2424
与 `5f099e55…` ts=…3323）—— 与 hub 400 里那句「行记 `bff93df1`… 实得 `5f099e55`…」逐字对应：
旧 `_row_for` 取的就是**第一条**（上一会话的）行。

### 验证

`nn-python-gate` 2128 passed（连跑绿）、根 `bun run check` 绿、`dashboard` typecheck+test
1103 passed 绿。测试新增：`tests/remote/test_deliver_zip.py` 三条（导入 ⇒ 账本 / 字段搬运（含
`expectedGames`）/ it0 与坏行不进账本）；`tests/remote/test_offline_deliver.py` 三条
（`test_rejected_round_is_skipped_but_the_rest_keep_flowing` /
`test_row_is_picked_by_matching_bytes_not_by_first_same_iter` /
`test_row_with_mismatching_fingerprint_is_dropped_not_sent`）；`tests/remote/test_offline_notebook.py`
一条（引导模块每次刷新 + 实际加载那份的 sha12）。

---

---

## §26 离线课「点训练 = 重打包」：旧包先作废，导出失败再恢复（2026-09-22）

用户口径：**「重启离线课程时，需要把最新代码重新打进任务包，因为代码可能已经发生了变化」**，
并且明确**时机 = 用户点击「训练」那一刻**（`openCourse`），**不是** worker 取任务时实时打包
——hub 的 `/offline/task-pack` 永远只递盘上那一刻的文件，不现场构造（无隐藏的第二份真相）。

* **触发点**：`course-lifecycle.openCourse`（离线模式）→ `launchTaskBundleExport(c)`。停课 →
  重新开课即重打一份；课已开着再点「训练」也会重打（开课无「已开课即拒」门）。
* **为什么必须先把旧包作废**：包是**代码快照**（`code.zip`/`ts_code.zip`/`commit` + `code_sha256`），
  而导出要跑几分钟。若只在后台重导、旧包仍躺在 `tmp/<课>/task-<课>.zip`，云机会在导出窗口里
  探到**旧代码的包**并拿它跑完整段——且看起来完全正常。
* **作废 = 挪走不是删除**：`tmp/<课>/stale-packs/task-<课>.zip.stale-<时间戳>`；此后
  `/offline/task-pack` 404，而云机 `obtain_pack` 的等包循环本就按「404 → 稍后重试」处理
  （默认 30 分钟）⇒ 它等新包，不退回旧代码。作废排在 `exportGuard` **之后**（拒启 = 零副作用，
  与课程生命周期的既有约定一致）。
* **作废的反面必须有人管**：导出启动失败 / 子进程中途死掉 → 盘上就没包了，而旧包是此刻唯一
  还能跑的东西。两道恢复：启动 throw 时立刻 `restoreTaskBundle`；进程退出后 `watchExportExit`
  兜底 `restorePackIfMissing`（线上路径没新包 ⇒ 把**最新**归档搬回来，并往 `export-bundle.log`
  追一行 `[作废兜底]`）。
* **回执必须说出来**：开课/导出的 detail 里明写「旧包已作废 → 导出完成前云机取不到包（404），
  它会等新包——这是预期行为，不是故障」，否则「云机拉不到包」会被当成事故排查。
* 测试：`dashboard/tests/server-api-task-bundle.test.ts`（作废挪走不丢件 / 幂等 / 无包不报错 /
  失败恢复不覆盖新包）。

---

---

## §25 离线整段五件套：云机按计划采够样本 / 回传与 PPO 并行 / 云上 A 层 eval（与 PPO 并行）/ 多课程串行 / 断点续跑锚点（2026-09-22）

用户指令五条（原文见下），一次做完并把「同口径」做成**构造性质**（共用同一份函数）
而不是靠人比对。

| # | 指令 | 落地 |
|---|---|---|
| 1 | 云端按 `target_transitions` 采够样本，与本地集群 rollout 一致 | `worker/volume_waves.volume_block/initial_wave_pairs` 抽成共享纯函数；计划带 `volume` 块，`pairs_for` 走它重放；训练侧 `per_stage_quota` 随逐轮 manifest 传递 |
| 2 | 回传权重/opt/指标与 PPO **并行**，失败不打断 PPO | `offline_deliver` 后台单写者线程（`submit_round/submit_final/close`）+ `run_loop` 三出口有界 flush；同步模式保留（`background=False`） |
| 3 | notebook 增加「是否在云机跑 eval」 | `CFG.eval_on_cloud`（+`eval_slots`/`eval_game_timeout_sec`）→ `--eval-on-cloud`；语料/行/结算全部取自 in-loop 同一份实现 |
| 3b | 云机 eval 与下一轮 PPO **并行**（eval 吃 CPU，不该阻塞 PPO） | `remote/offline_eval.CloudEvalRunner`（后台线程 + 单飞 + 有界交接 + 段末有界 `drain`） |
| 4 | `CFG.course` 支持多个离线课程名，云机串行逐个完成 | `offline_boot.courses_of`（字符串/列表/逗号通吃，按序串行，中途失败停在那里并列出剩余）；`run_one_course` 逐课一层工作目录 |
| 5 | 断点续跑：回传或人工导入的权重/opt/指标，再领任务时交给云机续跑 | hub `GET /offline/resume`（+`/offline/resume/blob`）选**最新同轮齐全**的轮次；云机 `fetch_resume` → `run_loop --resume-dir` → `apply_resume_overlay` 采纳 |

### 「同口径」在哪几处是**同一份代码**

* 语料：`worker/eval_local.a_eval_seed_list`（双轨锚点 50 + 当轮轮转 50 也在内）——`remote/offline_eval.eval_pairs` 只是 `[ (s, sd) for s in stages for sd in a_eval_seed_list(it, n) ]`；
* 行 schema：`worker/eval_local.eval_row` 是**唯一**的行构造点（in-loop 派发器 `record()` 里的 60 行字典已删、改调它）；
* summary：`settle_eval_summary`（含双轨 `anchor_wr/rotor_wr`、技能子指标、掉落三列、`nodes` 分布）；
* `wver`：权重**文件字节的 sha256**（`ArtifactStore.sha256_file` ≡ `common.distribution.weights_fingerprint`）⇒ 云机评的 W(it) 与本地/节点评的同一 W(it) 在账本里同 wver，可直接配对。

云机局的 `node` 字段写 `"cloud"`（与 `local`/节点 id 分开，summary 的 `nodes` 里一眼可辨）。

### 并行语义（本次最容易被后人改回去的一处）

`CloudEvalRunner`：`submit(it)` **立刻返回**（后台线程跑局）、同一时刻只评一轮（上一轮还在飞时
有界等 120s 交接，仍不空闲就**跳过本轮**而不是排队——排队的 eval 只会越落越远）；段末 `drain`
给在飞的局 600s 有界时间落账（超时只记 WARN：已落的逐局行有效）。三个出口（complete/noop/failed）
都调 `_close_eval`，且**先收评估再 finalize**——否则 artifacts.zip 里少掉刚评的那一段。
回归钉在 `tests/remote/test_offline_eval_cloud.py::test_submit_does_not_block_ppo`（量的是提交耗时 < 0.5s，
谁把它改回同步这个用例立刻红）。

### 读数回程（三条，都必要）

1. **artifacts zip**：`ArtifactStore.finalize` 把 `eval_log.jsonl` 打进包（原来只打 plan/manifest/
   readme/state/metrics/it-*——云上白评一轮的那种漏）；
2. **人工导入**：`remote.deliver_zip` 导入时把包里的 `eval_log.jsonl` 并进课程账本
   （`<traj>/<课>/eval_log.jsonl`，按 `(iter,wver,stage,seed)` 去重）——**含 summary**：
   2026-09-23 之前只并逐局行、把 summary 丢掉，而控制台的表/弹窗/开课回执与门判据
   只认 summary（「课程侧重算」对纯云腿不成立）⇒ 整段读数上不了屏，见 **§35**；
3. **实时补传**：`_post_artifact` 的体里带 `eval_rows`（只本轮的、无 `source` 的逐局行，上界 400 条；
   **另带本轮 summary 一行**，见 §35），
   hub 侧 `_HubQueue.merge_eval_rows` 并进课程账本 ⇒ 段内就能在板子上看到读数。
   ⚠ **时序陷阱**（并行带来的顺序后果）：产物 POST 发生在落盘之后而评估还在飞 ⇒ 第一次投递
   时这一轮的 `eval_rows` 还不存在（若只做这一条，实时路径会**永不**带上读数——看着实现了、
   实际零命中）。处置：`CloudEvalRunner` 的 `on_round_done` 钩子在评估落账后调
   `OfflineDeliverer.submit_eval_round(it)` 把这**已投递的轮次重投一次**（hub 对重复投递幂等
   但仍并账 eval 行）——重投排在真积压之后，探活失败则退回队里下次再试。

### 断点续跑的锚点选法（用户口径：必须同轮齐全，否则退到更早轮）

* hub 的两个来源：`<job_root>/offline/<run>/it-NNN/`（自回传）与 `<traj>/<课>/deliver/<run>/it-NNN/`
  （控制台「导入产物」）；三件（`weights.json`/`opt.tar`/`row.json`）缺一就**不认**这一轮，从更大的
  it 往下退；同一 it 两个来源取目录 mtime 更新的那份。缺 opt 只是 Adam 归零、缺 row 只是曲线少一点
  ——两者都「看起来能跑」，所以判据卡在选轮这一步（`tests/hub/test_offline_resume_anchor.py`）。
* 云机侧：`fetch_resume` 三件拿不齐就**整个锚点作废**（半套锚点比没有更危险）；`apply_resume_overlay`
  只采纳比产物当前 `last_it` 更新的锚点，指纹不符即拒（传输损坏不得进产物目录），同轮同名幂等。
* 端点：`GET /offline/resume?course=X` 的 `resume: null` 是**正常应答**（云机要能区分「hub 说没有」
  与「端点不可用」）；blob 端点只服务当前锚点 + 文件名白名单（不是通用文件服务）。

### 别的

* 一个真坑（ruff 抓的）：多课程重构后 `build_run_argv` 里的 `course` 变量已删但引用还在
  （F821）——`--hub-course` 会带空串/直接炸；同处还修了 `RUF034` 的恒假三元。
* `remote/offline_eval` 参与 `sys.path` 时的 stdlib `queue` 遮蔽风险：本模块**不用** `queue`，
  用 `deque`+`Event` 手写单飞（`trainer/dispatch_queue.py` 会遮蔽 stdlib，历史上已踩过一次）。
* 测试：`tests/remote/test_offline_eval_cloud.py`（口径/执行/并行/采纳）、`tests/hub/test_offline_resume_anchor.py`
  （hub 选轮 + 端点 + 补传并账）、`tests/remote/test_offline_eval_wiring.py`（装配/收线/argv/拉取/导入合并/多课程）。
  门禁：`nn-python-gate`（ruff+mypy+pytest 2065 用例）39s 绿、`bun run check` 38s 绿。
* **未做**（下一手可接）：云机 eval 的读数不进 `dist-agent-meta.jsonl`（采样机健康表不含云机腿）；
  云机 eval 用的是云机自己的 CPU（不是节点池）——「云上的 eval 与 in-loop 的节点集群版差多少」
  还没有同权重的对照实测（口径相同，算力不同）。

---

---

## §24 教训：毒包熔断 + worker 崩溃响亮回传 + claim 可观测 + 发布端自检（accident.plan §4.1/4.2/4.3/4.5/4.6，2026-09-21）

**背景**：C-0 it58（job `43a4eb01cf9fe35c`）的 payload 被 hub served **约 40 次**（每 5 分钟
一次，对齐认领 TTL 300s），每次 worker 都在同一处 `BadZipFile` 炸掉、零回传，训练侧只有
3×1800s 超时——**三方合谋烧 3.5 小时，零告警**。§4.0/4.4 已修「炸的那一处」（解包判别先
tar 后 zip）；本轮补的是「**炸了要有人知道**」那一层。

| 项 | 落地 |
|---|---|
| §4.1 熔断 | hub `_JobStore` 新增 `_reclaims`（认领后**零回传**计数）与 `_frozen`（冻结记录），阈值 `FREEZE_AFTER_RECLAIMS = 3`；冻结即移出可领取池 + 一行响亮告警（job/课程/最后认领者/次数）；`/status` 报 `frozen`、`/result` 报 410 + `fail_kind=PoisonFrozen` ⇒ 训练侧**立刻**带原因停腿；人工解冻 `POST /admin/unfreeze?job_id=` |
| §4.2 崩溃响亮 | `remote/worker.py::job_body_error(phase, e)`：restore（model/opt、kickstart ref）与 grad（load_episodes/chunk/ppo_update）段的崩溃按**内容决定性**归 `ProtocolError` ⇒ 走**既有** `report_job_failure → JobFailedError` 链（带 traceback 摘要）；OOM / `OSError` / `MemoryError` 仍按瞬态 `raise` 回去重领 |
| §4.3 claim 日志 | 每次 claim 一行（job/课程/worker/lease/`reclaims=` 非零才带），本次事故现场靠 `payload served ×40` 的 cadence 反推，太贵 |
| 观测面 | `/admin/queue` 每课加 `frozen` 块（谁被冻、冻在几次）；冻结告警一次性（`consume_freeze_announcement`，不会每次轮询重喊） |

**为什么熔断是「独立第二状态」而不是复用失败标记**：`hub_client.py` 规定「重发同 job_id
清失败标记」（重发即重试）。冻结若住失败标记字段，**重发当场解冻**，本次事故照烧 3.5 小时。
两者正交：重发不清冻结（`publish` 不碰 `_frozen`），解冻只走人工入口。

**为什么计数点必须收在一个入口（本轮第二个坑）**：「租约过期」有三个观测入口——`claim()`、
`lease_worker()`、`claimable_job_ids()` 的资格判定。只在 `claim()` 里贴计数会被控制台每秒轮询
的 `/admin/queue`（走 `lease_worker`）抢在前面回收，计数**恒为 0、熔断永不触发**。处置：三者统一
走 `_collect_expired_locked()`（持锁调用），并把这条写成用例（`test_admin_queue_observation_path_also_counts`）。
这是本仓「判据要有唯一入口」的第三次同一教训。

**为什么阈值是 3 而不是 1**：合法重试真实存在（worker 挂一次、换台机器接着跑），3 给了一轮
自然愈合窗口（≈15 分钟），又不放过 3.5 小时的静默空转；拿不准的崩溃归瞬态——**熔断覆盖
「未知死法」，判错方向有兜底，而错钉终局没有**。

**§4.5/4.6 同轮落地（发布端把毒包拦在上传前）**：自检与重打循环长在 `hub_client.pack_payload_zip`
（唯一发布侧打包入口 ⇒ 不存在“某个调用者忘了自检”；重发走同一函数，“重发复用 payload 同样先过此链”
自动成立）。① **reader 全链自检**：调 `protocol.unpack_payload` **本体**（内部调 `_extract_archive`）
再断言解包出的 shard 目录与打包输入**逐名相等**——“能打开”会被本次毒包穿透（它 tar 打开完全正常）；
② **旧判别反向探测**：`zipfile.is_zipfile`（故意用旧启发式，旧 worker 发版前仍在跑），抽成
`_old_heuristic_misjudges` 并写死注释“它存在的意义就是模拟旧 worker”；③ 不通过 ⇒ 重打，但重打**必须
显式扰动**（写 `payload.perturb` = `repack-{n}`）：打包确定性 ⇒ 不扰动就逐字节相同、旧判在同一份
字节上永远为真、闭环永不收敛（这是评审判死原“换 job_id 重打”方案的根据）；④ 上限
`PAYLOAD_SELFCHECK_ATTEMPTS=3`，触顶 `ProtocolError` **响亮放弃、不发布**。

**新发现（夹具是真字节）**：把一整个真 zip 接在真 tar.xz 之后 ⇒ `is_zipfile` 为 **True**
（`_EndRecData` 只验 EOCD 的注释长度自洽，**不**验中央目录），而 `tarfile` 照旧完整打开——
这就是本次事故字节形状的最小重现，也解释了“完好的 tar.xz 为什么会被判成 zip”。
**成本实测（不是推算）**：16 核、240 shard / 480 文件 / 1.77MB ⇒ pack 0.67s、自检 **1.18s**
（+1.2s/轮发布，几乎全在“建 480 个文件”）、探测 ≈0.000s；事故代价 3.5h。
**坑**：试解目录**不能**用 `tempfile.TemporaryDirectory`（回收走 `shutil.rmtree`，本沙箱删除 shim
会 `raise SystemExit` ⇒ `ignore_errors` 拦不住、当场打死线程）——改 job 目录下 `.selfcheck/` +
`rmtree_best_effort`。

**验收（盘上）**：`tests/hub/test_poison_freeze.py`（9：达阈冻结 / 主动 release 不算 / 已结算不算 /
`/admin/queue` 路径也计数 / 告警只喊一次 / **重发不清冻结 + 解冻回池** / 训练侧立刻 `JobFailedError` /
解冻端点 400·404·409 / claim 与冻结各一行日志）；`tests/remote/test_payload_selfcheck.py`（7：真字节分叉 /
探测确实用旧启发式 / 好包一次通过且无扰动标记 / 产物不符·垃圾·缺额外文件三种不通过 / 误判 ⇒ 扰动重打 /
自检失败也重打 / 触顶响亮放弃 + 三次字节各不相同）；`tests/remote/test_job_body_crash.py`（5：内容决定性 →
`ProtocolError`、瞬态原样放回、restore/grad 两段确实被包、已判定 `ProtocolError` 原样上抛）；
顺带修掉一个**既有 flake**：`test_hub_push_dispatch.py` 用例依赖 mtime 判定，Windows 系统时钟
节拍（~15.6ms）内两次写会拿到相同 mtime ⇒ 全量套件下偶发假红；改为显式 `os.utime` 递增。
门禁：`bash tools/githook/nn-python-gate.sh` 全绿（ruff+mypy+**1940 passed**）。

---

---

## §23 引导期大 body 护栏 + wire 账聚合：M1（低速重抽）的收尾（2026-09-20）

**一句话**：M1 的坏签重抽只盖了 worker 侧四段 GET（payload/code/ts_code/blob），而**最贵的两段
跑在 code.zip 之前**（引导 `GET /code` 的 code.zip、离线盘 `task-pack`）——那里连一行进度行都没有；
同时账只有「逐 job 原文」，没有 §7.2 要求的分位数。收尾 = 把同一套判据接到那两个段，并让账可复算。

### 三个口子

| 口子 | 为什么漏 | 落法 |
|------|---------|------|
| 引导期 code.zip / task-pack | 跑在 **code.zip 之前**时 `remote.worker` 还不存在（鸡生蛋） | `remote/tailscale_boot.py::fetch_guarded`；`notebook_boot._pull` · `offline_boot.fetch_task_pack` 改走它 |
| `wire` 只有原文、没有聚合 | 验收口径是 p50/p90 + 每组 ≥10 job，人眼扫不出来 | `nn-training/tools/wire_report.py`（三类行 → 逐段 p50/p90 秒 · p50/worst 速率 · bad% · reroll · 命中） |
| ts_code 缓存命中不进账 | 只漏这一处（code/blob 都记了） | `_ensure_ts_code` 命中即 `_wire_hit(jid, "ts_code")` |

### 护栏（与 worker 侧孪生）

分块读 256 KB + 进度行 + 停滞 45 s（`BOOT_IDLE_TIMEOUT_SEC`）+ 调用方的墙钟预算
（code.zip 300 s、task-pack = 既有 `PACK_TIMEOUT`）+ **首块判一次**的低速重抽
（`max(80KB/s, 本会话最好速率/4)`、预计剩余 >20 s、≤3 次、**末次必硬传**）；`HTTPError` 原样上抛
（401/404 是确定性的答案，不是抖动，由调用方按状态码处置）。
**住 `tailscale_boot` 的理由**：三个 notebook（训练 cell / 连接体检 / 离线盘）都拉它——与
`resolve_hub_url` 同一条「单源一份」；新开文件要改三份 notebook 的 raw 清单（notebook 是要重发的
交付物），而 `net_http.py` 在 code.zip 里、引导期够不到。
**孪生而非共享**：引导期只能 import 它自己与 `tailscale_boot`；两边各自单测钉同一组数字
（`test_wire_reroll.py` · `test_boot_wire_guard.py`），**改一边要同步另一边**。

### 账聚合的一处口径纠偏（重要）

工具有意**不报「速率 p90」**：坏签是**低尾**（13 KB/s 排在排序最前）⇒ 报速率 p90 量到的是好签
那一端，会把 321.8 s 的坏签读成「一切正常」。所以速率只报 **p50 + worst**，尾部看 **bad%** 与
**p90 秒数**（秒数那边坏签就是高尾）。这是 §7.2「报 p50/p90，不报均值」的落地口径。

### 备选与否决

- **往 cell 的内联回退里复刻护栏** —— 不做：那是「GitHub raw 拉不到时的最小 pull 路径」，80 行进
  cell 与「cell 只留 CFG / 凭据 / 保活」正面冲突；代价写在 plan §4.0.1。
- **只加进度行、不做重抽** —— 否：进度行治「看不见」，106 s 的坏签仍要付；重抽成本 ≈ 建连。
- **判据单源化（worker 反过来 import tailscale_boot）** —— 否：方向反了（worker 是产品），且把两个
  已发布、各有测试的实现绑成一个发布单元。
- **`tools/remote_wire_scan.py` 当作已有的复核手段** —— 事实纠正：**该文件不在仓里**
  （`git ls-files` 只有 `test_wire_cf_tunnel.py` / `test_wire_reroll.py`）⇒ plan §1.2 的体积表
  无法就地复现；plan §6/§7.3/§9 已标注，替代口径 = worker 的 `result=` 字节数 + 协议层用例。

### 验证

- 新增 `tests/remote/test_boot_wire_guard.py` **17 例**（判据/停滞正文/超预算/有界重抽/末次硬传/两处接线/
  护栏不可用的兜底）+ `tests/remote/test_wire_report.py` **11 例**（现场原文解析/最近秩/命中不采样/
  重抽不重复计数/CLI）+ `test_wire_reroll.py` 补 1 例（ts_code 命中进账）。
- `tools/wire_report.py` 对现场原文**实跑**：`job:payload` p50 3.9 s / p90 **321.8 s**、worst 11 KB/s、
  bad% 50%、reroll 1（正是 §22 那两次坏签的形状）。
- 门禁：nn python 全量绿 —— ruff · mypy **303 files** · pytest `tests/` + `e2e/`
  （单跑一次记数：**1896 passed in 30.98s**）；完整门禁（含 ruff/mypy 并行）**37s**。

### 遗留（未做，已写进 plan）

- plan §M0（引导↔worker 的 code 交接：同一 sha 一次会话不传两次，现场白传 1.43 MB / 106 s）——
  仍是最优先的下一件（零协议）。
- 实机采一组 ≥10 job 的 `wire:` 样本，用 `wire_report` 的 bad% / p90s 校准 §8-4 的阀值。
- `tools/remote_wire_scan.py` 要重写回仓，否则 §1.2 的体积表不可复现。

---

---

## §22 大 body 低速重抽 + 每 job 传输账：痛在连接抽签的尾部，不在字节均值（2026-09-20）

**一句话**：同机同 hub 的传输速率是 **44× 双峰**（13.5 KB/s ↔ 990 KB/s），所以「瘦身」不是
第一杠杆——**换一条连接**才是。

### 现场（同一台 V100 / 同一 hub / 同一隧道）

| 时刻 | 端点 | 字节 | 耗时 | 速率 |
|------|------|------|------|------|
| 10:41:35→10:43:04 | payload | 2,012,020 | 88.6 s | **22.7 KB/s** |
| 11:25:01→11:25:06 | payload | 4,848,536 | 4.9 s | 990 KB/s |
| 12:49:28→12:49:32 | payload | 3,454,884 | 3.9 s | 885 KB/s |
| 12:49:58→12:51:30 | code | 1,433,893 | 106 s | **13.5 KB/s** |
| 12:51:30→12:51:42 | opt_init blob | —（无进度行 ⇒ <5 s） | — | ≥120 KB/s |
| **12:59:29→13:04:51** | **payload** | **3,486,200** | **321.8 s** | 首连接 **6–9 KB/s** 烧完 300 s 预算；**重试换连接后 354 KB/s**（余下 0.6 MB 只用 5 s） |

12:49 那两行是**相邻 3 秒的同机请求**；12:59 那次「重试」其实就是一次**意外重抽**——只是由
`BODY_TOTAL_TIMEOUT_SEC` 在 **300 s 之后**触发（而不是首块的 ~39 s），321.8 s 里约 280 s 白等。
`urllib` 每个请求新建连接（`net_http.urlopen` → `OpenerDirector.open`，无 keep-alive 池）
⇒ 云机侧 ha-connection / 边缘节点决定这条连接的质量。

### 修法（`nn-training/remote/worker.py`）

- **判据**（纯函数 `_reroll_decision`，阈值只有一处实现）：首块速率 < `max(WIRE_MIN_RATE=80KB/s,
  本会话最好速率/4)` **且** 按此速率预计剩余 > `WIRE_REROLL_BUDGET_SEC=20s` ⇒ 抛
  `WireSlowError`（带已收字节数/速率/预计剩余，**有正文**：同裸 `TimeoutError()` 的教训）。
- **只在首块判一次**（`probed` 一次性）⇒ 每次重抽浪费 ≤ 一块（256 KB），**不可能退化成
  「再整份重传一遍」**。
- **`_get_with_retry` 不退避重抽**（重抽的价值就在快）；上限 `WIRE_REROLL_MAX=3`，且
  **最后一次尝试永不可重抽**——慢链路不会变成「永远下不完」。只对幂等 GET 开放。
- **POST result 永不重抽**（产物上行，走既有 5 次退避）+ 只记账。
- **每 job 一行传输账**：`job X: wire payload=3.32MB/321.8s(10KB/s) code=cache-hit
  result=0.89MB/3.7s(245KB/s) reroll=1(wasted 0.25MB) 合计=…`；零字节命中（code/blob 缓存、
  preloaded）也进账（否则读数失真）；push 模式（`worker_server`）同样 flush；未 flush 的 job
  封顶 4 个（防无界增长）。

### 验收基准与教训

- 验收：12:59 那次若带本改动 ⇒ 首块（39 s 处）即判坏签 ⇒ 预期 ~50 s（而非 321.8 s）。
- 教训：**可观测性先于优化**——「13.5 KB/s 与 3 秒后 ≥120 KB/s」这种对比，只有在有了进度行
  之后才看得见；上一节（§21）加的停滞/进度判据是本节判据能出台的前提。
- 门禁：nn python 全量 **1859 passed**（ruff + mypy 绿），新增 `tests/remote/test_wire_reroll.py`
  17 例（判据/相对阈值/上限/最后一次不重抽/浪费有界/账行形状/产物不重抽）。

---

---

## §21 大 body 传输停滞：两侧同时沉默（2026-09-20，用户报障：云机 claim 第二个 job 后几分钟无动静、无日志）

**一句话**：云机领到 `it2` 的 PPO job 后卡在 payload 下载里 **5 分钟一行日志都没有**——
不是没做事，是**两侧都没有停滞判据**：worker 端 `download_payload` 只有一把 `timeout=300`
的整读（socket 超时抛出的是**没有正文**的 `TimeoutError()`，`_get_with_retry` 把它 `repr`
进日志 = `TimeoutError()`，等于没写；过程零进度输出），hub 端 `wfile.write()` 压根没有发送
超时（对端半开 = 永久阻塞）。而 `/payload` 的访问行属于高频静默规则 ⇒ **两端日志同时一个字
没有**，现场只剩「卡住」。

诱因（同机取证）：`tmp/cloudflared-*.log` 同期每 5 分钟一条
`lookup region1.v2.argotunnel.com: i/o timeout`（DNS 劣化窗口；隧道只有 1 条 ha-connection）——
**小 POST（心跳/轮询）照常、大 body 卡死**是这类劣化的典型指纹。

### 修法（卡住必须有名字、有进度、有界）

| 位置 | 判据 | 行为 |
|---|---|---|
| `remote/worker.py::_read_body` | 空闲 45s（`BODY_IDLE_TIMEOUT_SEC`）无新字节 | 抛**有正文**的 `TimeoutError`：`body 停滞：45s 内没有新字节（已收 N bytes / 共 M）` |
| 同上 | 总预算 300s（`BODY_TOTAL_TIMEOUT_SEC`） | 治「永远在滴水」 |
| `download_payload / code / ts_code / blob` | 进度回调（≥5s 一行） | `job X: payload 下载中 3.20 MB / 4.85 MB (66%) 用时 12s（270 KB/s）` |
| `hub/server.py::_bytes` | 发送超时 60s（`SEND_TIMEOUT_SEC`）+ 256KB 分片 | 停滞即断并打印 `已发 N/M bytes`；≥256KB 的 body 完成时打一行（可对账速率） |

缺省路径未变：`_request` 只在给了 `idle_timeout`/`progress` 的下载路径上改走分块读，
`poll_job`/`post_result` 等小请求行为逐字节不变。

回归：`tests/remote/test_body_transfer_guard.py`（8 例；含真 TCP socket 的「读端不读 ⇒ hub
≤发送超时断开并打印已发字节数」，以及「停滞 ⇒ 一条带原因的日志 + 退避重试」）。

**同窗口的 hub 停服 = 人工操作（用户确认手动关的）**：`stopComponent` 杀进程后正是
`clearAnyComponent`（条目没了 ⇒ exit-watchdog 没有可标记的对象），不是崩溃。
教训：组件级决策只打控制台 stdout、不落文件 ⇒ 从盘上证据无法区分「人工停的」与
「自己死的」——同类报障**先问是不是手动停的**；已修：控制台现在把启/停/重启/判死/开课/停课
全部写到 `tmp/training-start/console.log`（稳定文件名 + 会话头，DECISIONS
§2026-09-20-console-decision-log）。

---

---

## §20 离线训练模式：启动选在线/离线 + 云端整段执行 + 补传归位（2026-09-19）

**用户口径**：启动课程训练时指定在线/离线（缺省在线）；离线 = 下载任务包上云自跑，或由
带特别标识的云端 worker 在线领取；`battle.offline.ipynb` 带「是否实时回传 hub」开关（不实时
回传则跑完统一打包手动导入）；notebook 先试连 hub 取包，不通则等人手动上传。

**四个已拍板**（讨论后）：① 离线启动后本机**发一个整段 job + 保留导包按钮**；② 「特别标识」=
worker **自报能力**（`X-Battle-Offline: 1` / `--offline`），不是课程绑定；③ notebook 实时回传**默认开**；
④ 段内逐轮进度**要**回传控制台。

**模式 → 键的唯一换算**（`stack/specs.ts::trainModeKnobs`）：离线 ⇒ `courses.<课>.{rollout_src:'run',
run_iters:-1}`（声明 + 段长，缺一不可）；在线 ⇒ **撤标记**（删段长；课程级 `run` 也删；别的覆盖
不动）。离线档的 `run` **绝不**写全局 `rl.rollout_src`（那会把所有课一起拖进离线）。

**本轮的另一个收获 —— 一条存量真 bug**（e2e 把它逼了出来）：补传体里原来没有**可用的课程身份**
（`manifest.course_name` 是课程文件的 `name` 字段，与 hub 的课程键 `<traj>/<课>/` 不是一回事）
⇒ **多课程 hub 下每条 `/offline/artifact` 都被 400「无法归属课程」拒掉**，节点侧补传**整体停用**
（体是自己造的，重试不会变对）。训练照常，唯一症状是控制台上段内进度永远空着。

**修法**：归位键由**生产者**带（不是 hub 猜）：领活路径 = hub 在 `/jobs/next` 里下发的 `course`
（本来就发了，只是没人往下透传）→ `run_plan_job(hub_course=)` → `make_deliverer(course=)` → 逐轮体
与段末摘要都带；全离线包路径 = `--hub-course <CFG.course>`（offline_boot 写进 argv）。空 = 单课程
hub（键就是空串）⇒ **不带**这个键，逐字回到旧形状。

**e2e**（`e2e/test_offline_training_e2e.py`，真 hub 进程 / 不跑真 rollout·PPO·eval）三条：
① 离线整段 job —— 普通 poller 先领到**在线课**那份、再轮仍是 None，带标 poller 领到 `kind="run"`
（并自报 `plan_sha256`）；hub 日志有「离线课整段交领」；② 真 `OfflineDeliverer` 逐轮补传 → 落
`<traj>/<课>/remote-jobs/offline/<run>/it-NNN/` → `GET /admin/offline` 报出 `{its,count,last_mtime}`
（控制台 `parseOfflineProgress` 吃的就是这个形状）+ 重传幂等 + 不串到另一门课；③ `GET /offline/task-pack`
200（字节相等）/ 404（人读下一步）/ 401 / 400（路径越界）。

**控制台**：启动弹窗新增「训练模式 在线/离线」（缺省在线；服务端生效值 `run` ⇒ 打开就已选中离线，
否则重新开弹窗再点启动 = 静默拉回在线）；离线启动同时把该课 hub 模式置 offline（整段只给带标 worker）。
总览行新增离线段内进度（`段内 N 轮 · 最近 …`，超 1h 无新产物变醒目 —— 离线课唯一的「死」信号）。

**门禁**：nn python gate ✔ 31s · dashboard typecheck/test（675 pass）/lint ✔ · 三份 bundle ✔ · 根 `bun run check` ✔ 33s。

---

---

## §19 启动训练不选 pull/push 模式：传输成为部署事实，课程与 worker 节点正交（2026-09-19）

**一句话**：控制台启动一门课不再问 pull/push/local——**pull 零配置**（hub 在线 + 可选隧道，
谁在轮询谁领活），**push 只看 `nodes[].gpu_push` 是否登记**（配了就默认走 hub 中介派发）：
`courses.<课>.{remote_transport,push_node_url,remote_hub_url,hub_push}` 四个键从类型表、
python 读面与写面上全部删除，残留值由 `pruneLegacyCourseKnobs` 在启动时清掉。

用户口径：「启动课程训练时，trainloop 不需要指定 pull/push 模式。pull 模式是由远端 worker
自己请求，本机只需要保证 hub 在线，配以 tailscale/cloudflared tunnel。push 模式只看系统是否
已经配置了 push worker 节点，界面留配置入口，节点数据存 rl-config.json」；并再次强调
「课程任务与 worker 节点互相正交！所有 worker 都可能接到在训的课程任务！本地 worker 与
云端 worker 完全一致」。

**传达推（`stack/push-config.ts::remoteExecutionFace`，纯函数）**：登记节点数 = 0 ⇒ `pull`；
有节点 + `rl.hub_push`（**缺省 true**）+ hub 地址/token ⇒ `hub-dispatch`；否则 `direct-push`
（detail 里说清缺哪一项）。卡面徽章、启动详情、总览三处**共用这一份**，不再有「本课指向谁」
的按课认领。

**为什么必须删键而不能只改默认值**：课程定义**任务**，worker 节点提供**算力**。按课程的
`push_node_url` 意味着「同一门课换个机器跑就得改课程配置」，而 `local_push` 那种残留条目
**仍有读者**（python 的 auto 全取登记节点）⇒ 会把训练指向一条没人服务的本机地址，表面
「训练正常」。两个方向都是静默失败，故从写面上彻底移除、从读面上清掉。

**python 侧**：`_course_push_url` / `_course_hub_push` 删除；`_gpu_push_nodes(token)` 不再
按课过滤（登记即全部候选）；`_hub_push_opt_in()` 只读全局 `rl.hub_push` 且缺省 True；
`--remote-transport` 保留为「运维钉死一条路」的最后手段，但控制台不再代写。**冒烟预演的
`REMOTE_PUSH_NODE` 改为独占**——设了它就只它一个，否则伪节点失败时 failover 会把预演的 job
送上真 GPU（「冒烟不该碰真训练」）。

**控制台侧**：启动弹窗删掉模式开关与 push 凭据输入（只剩隧道/瘦身/rollout + 降级 + 预演）；
`console-state.trainerPpo` 与 localStorage `tc.train.mode` 退役，`setMode('trainer.ppo')` 响亮
拒绝；唯一配置入口 = 「push worker 登记」面板（`nodes[]` 增删改 + `rl.hub_push` 开关 + hub/面板
两列探活）；移除 worker 时不再改写「指向它的课程指针」（那个键不存在了）。

**门禁**：nn python gate 绿（ruff + mypy + pytest xdist，含重写的 `test_course_push.py`）·
dashboard `typecheck`/`test` **658 pass**/`lint` 0 · 三份 bundle 绿 · 根 `bun run check` 绿。
决策记录：`DECISIONS.md §2026-09-19-goalnn-course-worker-orthogonal · 全文 → 本文件 §32`。

---

---

## §18 多课程单 hub 端到端 + 回环 HTTP 绕开代理（P1 余下 ②）（2026-09-18）

P1 收口：`e2e/test_multi_course_single_hub_e2e.py` 把「一个 hub 进程服务所有并行课程」钉在
**真跨进程**链路上——真 hub 子进程（`--discover --push`，命令行不点课程名）+ 真
`worker_server`（starter 换成写结果的假执行器 ⇒ 不跑 rollout/PPO/torch）+ 训练侧真发布
（`publish_job(dispatch="push")`）与真等待（`wait_job` HTTP 轮询）。

```
训练侧 publish_job(dispatch="push")  →  <traj>/<课>/remote-jobs/<jid>/
hub（真进程，发现课程表）            →  push_client.submit_job（code.zip 随体）
worker_server（真 HTTP 契约）        →  GET /job/<jid>/result
hub accept_result（对账→租约→首写）  →  本课 result/result.json
训练侧 wait_job（控制台读同一份账本）
```

两个用例：① 两门课各发一份 job → 都完成、结果**各回本科目录**、账本不串课、worker
各收一次、派发器 `pushed=2/requeued=0`；② 离线课（`POST /admin/courses?mode=offline` 真热切）
不实时派发（job 停在队首、worker 没碰），同 hub 的在线课照常走完，切回在线后**同一份 job**
（不重发）立刻被推走。

### 实测踩到的四个口径（写进用例注释）

1. **就绪 ≠ 端口能答**：课程表是后台扫描登记的（`DISCOVER_SCAN_MIN_SEC=2s`），端口刚答
   200 时课程表还是空的——只等端口就会假红（首版就这么红的）；等的是「`/admin/queue`
   能答 **且**课程表就位」。
2. **结果落的是 `result/result.json`**（不是 job 根下的 `result.json`），且可领池看的是
   **盘上有没有结果**，不是租约——成功后租约要到 TTL 才消失，所以断言是「无可领的活 +
   派发器自己手上没有在飞」，而不是 `inflight == []`。
3. **`job_completed` 是训练侧写的**（验收落位后 `mark_job_completed`），hub 只写
   `job_pending` + 落结果；用例显式走一次 `mark_job_completed` 并断言「只进本科账本」。
4. `--race off`：竞速广播会把同一份活推给两台，本用例要的是 1:1 派发。

### 顺带修掉的门禁真缺陷：**回环 HTTP 被环境代理截走**

`test_offline_deliver.py::test_offline_endpoints_require_auth` 在门禁里红过一次：hub 日志
明明两次 401，测试侧读到的却是 **502**。根因不在测试——本机用户级环境带
`HTTP_PROXY`/`HTTPS_PROXY`，而 `no_proxy` 写的是 `127.*` 这种通配，Python 的
`proxy_bypass()` **不认**（只认 `host == entry` / `*.suffix` / `.suffix`），实测
`proxy_bypass("127.0.0.1") is False` ⇒ **每一发去 127.0.0.1 的请求都被送到外部代理再转
回来**（代理抖动/回错误页 = 502），本机训练也凭空多一跳。

修法：新增 `common/net_http.py`（`is_loopback` / `no_proxy_opener` / `urlopen` 替身），
把四条本机 HTTP 出口接上——`hub_client._request`（训练侧↔hub）、`push_dispatch._http`
（hub↔GPU worker）、`worker._request`（worker↔hub，非回环仍用它的显式 ProxyHandler，
Colab 需求不受影响）、`offline_deliver._urllib_opener`；非回环分支刻意仍调
`urllib.request.urlopen`（保住测试里那条 monkeypatch 缝）。

复现→修复（§7）：`tests/remote/test_loopback_http_no_proxy.py`（5 例）——把环境代理指到**死端口**
再打本机真服务，修复前三条出口全部 `ConnectionRefused`（我用临时脚本实测过：raw urllib
URLError、`net_http.urlopen` 200），修复后全绿；另有一例断言非回环仍走 urllib 默认。

只改生产侧还不够：**测试侧另加一层兜底**——`tests/conftest.py` 把精确回环主名
（`127.0.0.1` / `localhost` / `::1`）补进 `no_proxy`（`proxy_bypass()` 认精确匹配），8 个仍用
**裸 `urlopen`** 打本机临时端口的既有用例因此一并脱离代理（实测证据：只改生产侧时
`test_multi_course_hub.py::test_main_discover_picks_up_course_from_disk` 在满载下仍会
在 `/jobs/next` 那一步吃到代理的 `Errno 111`，而 hub 自己毫发无损）。生产靠代码、测试靠环境。

### 门禁

| 门 | 结果 |
|---|---|
| nn python gate | ✔ **1320 passed / 3 skipped**（+2 e2e +6 回环用例；ruff + mypy 干净）——连跑两次均绿 |
| 根 `bun run check` | ✔ 19s 绿 |
| dashboard typecheck / test | ✔ 15s 绿（本轮未动 dashboard） |

**P1 到此收口**；余下的「组件卡片按『单例角色 / 按课程』分组」仍按 §17 的说明推迟（属形状
整理，不阻塞任何链路）。

---

## §17 单 hub + 单隧道（P1 余下 ①）：hub/cloudflared 收敛为单实例 + 课程表从盘上发现（2026-09-18）

用户口径（原话）：`hubserver/trainingloop/selfNode/cloudflared 都只需要开一个进程，就能同时支持所有并行训练课程`。
本轮做 **hub + 隧道**（trainingLoop 是有状态会话，收敛要等 P2 的任务队列改造，见 DECISIONS 条目的「备选与否决」）。

### 形状：一个进程，一份地址，课程表来自磁盘

```
训练侧（每课一个会话）        共享实例（一个进程）
tmp/<课A>/remote-jobs  ─┐
tmp/<课B>/remote-jobs  ─┼─→ hub-server :<rl.hub_port>  --discover --traj-root <repo>/tmp
tmp/<课C>/remote-jobs  ─┘        ├─ 扫 <traj>/<课>/{remote-jobs,offline}（新鲜 1h 窗口）自动登记
                                 ├─ 每课一条 FIFO + 跨课程轮转（既有）
                                 └─ cloudflared（单隧道 → 同一个 hub 端口）
```

- **课程表不做注册**：训练侧把 job 发布到盘上就是「这门课在跑」的事实。扫描两处触发——`claim_next()` 前置（2s 最小间隔闸 ⇒ 新课程**下一次轮询**就能被领到）+ 后台 5s 节拍（push 模式/无 worker 时兜底）。登记后不撤销（课程暂停时在飞 job 的结果回传不能 404）。
- **新鲜窗口 1h**：陈旧实验目录的磁盘形状与残留 pending job 完全一样，误登记 = 把死课程的活派给真 GPU worker。
- **统计面唯一**：`scopeOf(key, course)` 是共享槽（`''`）的唯一归一入口；`sharedHubPort/sharedHubUrl/sharedTunnelMetricsPort` 是唯一地址来源（grep 门禁守 `slotPort(…, 'hub')` 零调用面）。
- **换代接管**：共享实例启动前把旧形状（per-course）条目活则杀、死则清账；per-course 条目**拒重建**（fail-closed），否则等于凭空再造一个 hub 读同一棵树。
- **单实例切换要搬状态**：`_adopt_solo()` 把 halt / race / worker 登记 / 鉴权计数从那份 `_JobStore` 搬到队列自己身上。
- **停机达令按课程下发**（连带必修）：单 hub 之前「一个 hub 一份 halt 布尔」≈ 按课程；单进程后那个布尔升格为**进程级**，A 课门禁 ABORT 会连坐停掉 B 课云机（表现为「云机莫名停机」，属最贵的静默故障）。故 halt/resume/status 一律支持 `?course=`（空 = 全课程），训练侧（门禁 / 启动清停机态）与控制台各自带课名。

### 验收

| 面 | 结果 |
|---|---|
| nn python gate | ✔ 26s 绿（ruff / mypy / 全量 pytest **1312 passed / 3 skipped**，含 `test_multi_course_hub.py` 24 例，其中 1 例是**真进程** `--discover` 主流程） |
| dashboard typecheck / test | ✔ 542 pass / 0 fail（`single-hub-tunnel.test.ts` 新 7 例；`cloud-halt.test.ts` +2 例按课程达令） |
| dashboard build:ui | ✔ 三份 bundle（app 61.8KB gzip / log / eval） |
| 根 `bun run check` | ✔ 32s 绿 |

### 踩到的坑（都留了回归）

1. **`tmp/*/remote-jobs` 写进了 TS 块注释** ⇒ `*/` 提前闭合注释，tsc 在下一行开始报 `Module declaration names…` 一类怪错。TS 注释里写通配路径要避开 `*/`。
2. **`withScratch(async () => …)` 不 await 回调** ⇒ `finally` 在第一个 await 处就恢复环境变量，异步体后半段跑去读**线上** `registry.json`，而那份里正好躺着历史遗留的 `hubServers[''] = {pid: 1}`（exit-watchdog 事故污染）——测试看起来「读到 pid 1」其实是读错文件。修法：测试夹具必须 `await fn(...)`。
3. **`_pump` 的 8s 上限在满载下会偶发红**：门禁拿 xdist -n 12 跑，假 worker 的 0.5s 探测超时在满载时会把**健康** worker 误判为「没答」⇒ 派发器把它当忙 ⇒ 没有机器能接活（`test_worker_refusing_job_requeues_to_another` 实测红过一次）。修法：假 HTTP 探测超时提到 2s + `_pump` 上限提到 20s（纯测试夹具余量）。
4. **子进程还活着时读它的 stdout 会阻塞**：`assert st == 200, f"{proc.stdout.read()}"` 一旦被改成**先读后断言**（不在失败分支里惰性求值），就变成等 EOF → 整个用例挂到 60s 超时（mypy 还顺手报 `IO[Any] | None`）。修法：`_startup_output(proc)` 只在失败时调用、且进程未退出时直接返回空串。
5. **`# noqa: BLE001` 在这个 ruff 配置下是 RUF100（未启用该码）**——写了反而红，异常兜底的注释直接当普通注释写。
6. **`toEqual` 比 ProcSpec 会因闭包函数不等而假红**（`healthy`/`ownsResource` 每次构造都是新引用）⇒ 逐可比字段断言（沿用 W4 的写法）。

---

## §16 hub 中介 push 派发（P1 余下）：队列顺序推空闲 worker + 周期探活 + 超时回落换人（2026-09-18）

用户指令：hub 中介的 push 派发 + worker 登记入口 + 周期 ping 探活，训练侧 push 改走 hub。
抉择与代价全文见 `DECISIONS.md §2026-09-18-goalnn-hub-push-dispatch · 全文 → 本文件 §32`，这里只记落地与实测。

**形状：派发权搬到 hub，训练侧只留一句话。** 训练侧发布时写 `manifest.dispatch="push"`
（= `--remote-transport hubpush`，或 auto + `courses.<课>.hub_push` / `rl.hub_push`），
之后回 `wait_job` —— 与 pull 完全同一条收尾链（三重校验 → 落位 → 记账），**不新增第二条
客户端**。hub 侧新模块 `remote/push_dispatch.py` 认领这份活自己推：

- `PushWorkers`（登记表）：读 rl-config `nodes[]` 里 `gpu_push` 的条目（控制台的 worker
  登记入口回写它们），**mtime 热重载**（写完配置不必重启 hub）；周期 `GET /ping` 更新
  在线/忙闲/排队；运行时增删走 `POST /admin/push-workers`（volatile，**且重载后仍保留**）。
- `PushDispatcher`（派发拍）：跨课程轮转 + **每课程至多一份在途**（课程内轮次有硬序）+
  只推**队首**且队首必须是 push job（不越过它推后面的）+ 四道闸（在线/不忙/在飞<并发/
  不在本次避让名单）；上传与等待在**每份 job 一条线程**里做（几十 MB 的 POST 不阻塞拍）。
- 回落：超时（缺省 45min 兜底）/ 连续探活失败（3 次）/ 拒收（409/428）/ 结果入账被拒
  ⇒ 放租约 + 避开那台 + 立刻换人重推（job 停在该课队首）。
- 结果入账与云机 POST **共用** `accept_result`（对账 → 租约 → 首写锁定）；`_post_result`
  改为调用它 —— 两条腿不可能一条校验一条不校验。

**探活的两条硬判定**（都会在回归里咬）：

1. **从没答过 = 不在线**：宁可这一拍不推，也不往一台可能是死的机器上推几十 MB。
2. **失败但未达阈值 ⇒ 当局忙**：状态未知必须当忙，否则一次隧道抖动就够调度器认为它空闲
   并二次推送同一门课（两份 PPO 抢同一轮）。

**缺省关**：`--push` 才启用（不打开连探活线程都不起），既有单课程用例与线上行为逐字节不变；
控制台经 `rl.hub_push` 透传，`--push-config` 显式指向仓库那份 rl-config（指到 per-course
目录 = 登记表恒空，是最难查的一种配错）。

**回归**（14 例，全用假 GPU worker server 的三件套 `/ping` `/job` `/job/{id}/result`，
不跑任何真实运算、不 spawn bun）：

- 纯函数：登记判据与训练侧 `_gpu_push_nodes` 同尺子（`gpu_push` + enabled 缺省 true + url）；
  四道闸 + 注册序稳定挑选。
- 登记表：mtime 热重载、非 push 节点不进表、探活写回在线/忙闲/计数、运行时增删。
- 全链路：happy path（推 → 结果落盘 → **真 hub 端点** `/jobs/{id}/status|result` 读得到 →
  wire 账 `payload_bytes/body_bytes` 实测）；忙的 worker 被跳过；**离线课一份都不推**；
  失联 → 回落队首换另一台（并断言跑死它的那台**不得**再拿同一份）；超时兜底；worker 拒收
  （409）→ 换台；**被篡改的结果**（data_fp 漂）→ 拒收 + 不落盘 + 换台重跑；队首是 pull 活
  → 一份都不推；没有空闲 worker → job 留队首、无租约残留；**训练侧真发布**
  （`publish_job(dispatch="push")`）走完同一条链；`/admin/push-workers` 读/增/删 + 未启用 409。
- 传输裁决（`test_remote_transport.py` +5 例）：`hubpush` 无条件走（缺 hub/token 响亮拒），
  `push`/`pull` 压过配置，auto 只在 opt-in + hub 齐备时切（旧部署一行不改）。

**门禁**：nn python gate **1301 passed / 3 skipped**（ruff + mypy 干净）、根 `bun run check`
（1851+ pass）、dashboard typecheck / test（309 例）/ `build:ui` 三份 bundle 全绿。

**本轮未做（P1 余下）**：控制台「worker 登记入口」UI 与面板重组（课程 select 自由可切 /
在训课程高亮 / 队列与 push 总览）、单隧道（hub/cloudflared 收敛为单例）、多课程单 hub 的
端到端 e2e（训练侧 hubpush → hub → 真 worker_server + 假 PPO）。

---

## §15 多课程单 hub（P1）：一个进程托管 N 份账本 + 跨课程轮转 + 离线课 + 分课程权重桶（2026-09-18）

用户指令：多课程并行训练流程与操作重组（上限先设 5；hubserver/trainingloop/selfNode/
cloudflared 各只需一个进程；hub 设 PPO 任务队列；离线课不实时派发但收回传；rollout 集群
按课程缓存最近权重；课程数 < worker 数时用单课程竞速；面板重组；e2e）。抉择与代价全文
见 `DECISIONS.md §2026-09-18-goalnn-multi-course-single-hub · 全文 → 本文件 §32`，这里只记落地与实测。

**形状：一个进程托管 N 份 `_JobStore`，磁盘契约逐字节不变。** 多课程不是换一套目录约定，
而是「同一进程里多挂几份账本」（仍是 `tmp/<course>/remote-jobs` + `training_log.jsonl`）。
这条取舍换来的是：既有 100 个单课程 hub 用例、`tmp/<course>` 约定、诊断工具全部照旧，
回滚只需改启动参数。

- `_HubQueue`（调度面）：路由（job_id → 课程，扫 job 目录一次并缓存）+ 每课程 FIFO +
  **跨课程轮转**（`rotation_order` 从上次派发的下一门开始）+ 离线课不参与 + 观测面。
- `claim_next(worker_id, race)`：挑活的唯一入口。超时回收时记下「谁跑死的」，在**还有
  别的活跃 worker** 时避开那位前持有人（用户口径「回落队首并改为推送其它 worker」）；
  独苗时允许自领（否则那台 worker 永远空转）。
- 竞速口径：`race_decision(..., active_courses=N)` = 「窗口内不同 worker 数 > 在派发课程数」。
  **缺省 `active_courses=1` 时与旧口径逐字节等价**（`< 2` ⟺ `<= 1`）⇒ 旧用例一行未改。
- 鉴权面提取 `_AuthGuard`（进程级一份，不按课程各算 ⇒ 封禁阈值不会变成 5×N）；单课程队列
  **借**那一份 store 的鉴权/竞速/停机状态。
- 权重桶按 `(course, kind)`（`tools/agent/weight-buckets.ts`，纯逻辑出列）+ 上传前预检
  `GET /v1/weights?sha=&kind=&course=`（命中连体都不传）。课程身份走进程级 `RL_COURSE_NAME`
  （在 `apply_course` 挂——训练进程唯一知道课程名的地方）。

**实测踩到的两个真缺陷（都有回归）**：

1. **「找不到归属」不能写成空串**：单课程队列（与旧单课程 hub）的课程名**就是空串**
   （`tmp/nocourse` 那套约定）。`course_of` 用空串兼作缺失值 ⇒ 单课程下 `/jobs/next` 刚派
   出的 job 立刻解析不到归属、handler 打到哨兵路径上 **500**（每一次拉活都失败）；
   补传路径同款 ⇒ 单课程每一次补传 **400**。两处都改成 `None` 表缺失。
2. **避让的判定时序**：在队列层「先读 stale 记录再比身份」恒为空——那一刻过期租约还没
   被回收，stale 记录还没写。修正为「闸在队列层（`may_avoid_stale_holder`：有身份 +
   还有替班），身份比对在 store 内」（那里才是回收之后的最新状态）。第一版就是这么写的，
   回归测试当场抓出来。

**另一条实测口径**：避让的闸看的是「窗口内活跃 worker 数」（180s），而租约 TTL 是 300s
——一个 worker 停 poll 超窗口即判离场。测试里必须按真实节奏刷 `note_worker`（活着的
worker 每几秒就打一次 `/jobs/next`），否则两台都被当离场 ⇒ 活跃数 0 ⇒ 避让不开（这是
**对**的行为：连一台活的都没有时，避让只会让这活没人干）。

**门禁**：nn python gate **1270 passed / 3 skipped**（+29 例：`test_multi_course_hub.py` 17 +
`test_weight_course_buckets.py` 12）；根套件（含 `tests/agent/weight-buckets.test.ts` 13 例）
全绿；ruff + mypy 干净。

**本轮未做（P1 余下）**：hub 中介的 push 派发（hub 主动推给空闲 worker + worker 登记入口 +
周期 ping 探活）与训练侧 push 改走 hub；单隧道（随单 hub 自然成立）；dashboard 重组；多课程
单 hub 的 e2e。**P2（用户已拍板）**：训练循环**迭代任务化**（一轮 = 一个任务、执行器不跨轮
持状态、状态全在磁盘），验收 = 「断开续跑 == 连续跑，逐字节等价」；允许牺牲 T4 预采、允许
本机降级改每轮载入、eval 尾巴改盘上轮询。

---

## §14 本机 hub 地址走凭据（`HUB_IP`）：两个 notebook 同键同口径 + 一条对账守卫（2026-09-17）

**用户指令**：`battle.tailscale.ipynb`，把本机 ip 也设置为 secret，避免每次都要手动输入。

**动机**：`CFG["hub_url"]` 是「**每个会话都要手填、值却长期不变**」的值——hub 跑在操作者本机，
Tailscale IP 在设备重注册前是稳定的。这正是 secret 的用途，而它此前是 CFG 里唯一还需要人肉
改的条目；模板值 `http://<本地TS_IP>:8787` 忘了改就会拿一个带尖括号的主机名去连
（错在 DNS 层，比当场点名难查得多）。

**一个键、两种取值**（不必记两套约定）：

```
HUB_IP = 100.64.0.5                     → http://100.64.0.5:8787（配 CFG hub_port，缺省 8787）
HUB_IP = 100.64.0.5:9999                → http://100.64.0.5:9999
HUB_IP = http://hub.tailnet.ts.net:8787 → 原样（换域名/协议/端口都行，同机 127.0.0.1 同）
CFG hub_url 含 "<" → 视为未填（返空串，由调用方响亮失败并点名该填哪个键）
```

`HUB_IP` 有值时**压过** CFG `hub_url`；未设时按 CFG 手填——老会话（没建这个 Secret）行为不变。

**单源一份，两个 notebook 共用**：解析逻辑住在 `remote/tailscale_boot.py::resolve_hub_url`，
消费点是 `notebook_boot.run()`（真跑）与 `diagnose()`（体检）——两个 notebook 都从 GitHub raw
拉这**同一个文件**（体检那边只拉它一个），所以口径不会两边漂。

**与 §2026-09-17-kaggle-cred-before-proxy 同一条时序约束**：`HUB_IP` 与另三个凭据**同批在
引导之前**读。它同样只能公网取（平台 Secrets），引导后 userspace 代理只转发 Tailscale IP ⇒
读出来会是空串；而若它被读成空，症状是「连不上 hub」——与真正的原因（地址没读到）看起来
完全不像，是最费排障时间的一类假象。

**notebook 侧改动**：

| 位置 | 改动 |
|---|---|
| 训练 cell CFG | 新增 `hub_ip` / `hub_port` 两条；`hub_url` 降为「手填兜底」 |
| 训练 cell 内联回退（远端模块拉不到时唯一的活路） | 复刻同一段解析 + **打日志记来源**（`hub = … （来源：HUB_IP / CFG hub_url）`），失败信息同时点名 `HUB_IP` 与 `hub_url` |
| 体检 cell | 自己读 `HUB_IP` 并把 `hub_ip`/`hub_port` 喂进 `diagnose()` |
| 两 cell 的说明（markdown） | 凭据清单补 `HUB_IP`；pull 行不再指向一个要手改的 CFG 值 |

体检 cell 必须同口径，否则会出现「**体检说连不上、真跑却连得上**」这种最难信的一种诊断结论；
`diagnose` 里那句「未配 hub_url，跳过」也改成「未配地址（HUB_IP 凭据 / CFG hub_url）」——
体检报告里的跳过一次不该让人再去猜该填哪个键。

**回归守卫**：新增 `nn-training/tests/remote/test_notebook_hub_ip.py`（**14 例**）。notebook 不 import
仓库代码，所以按 `test_tpu_probe_notebook.py` 的做法把 cell 文本抠出来**独立执行**——
但不止「有这几行」，而是把内联回退算出的 `_hub` 与 `resolve_hub_url` 的返回值**逐例对账**
（8 例取值 + 2 例未填→`SystemExit` 且点名两个键 + 缺省端口跟随 `HUB_DEFAULT_PORT`），
再钉两个 cell 的读取位置早于代理引导、体检 cell 把 `hub_ip`/`hub_port` 喂进 `diagnose`。
先红后绿验过：把 cell 里的缺省端口字面量 `8787` 改成 `9999`，对账断言当场红。

**存量测试立即咬到新凭据**（这是好信号）：`test_bootstrap_proxy.py` 的「凭据前置」用例
（假 secret 只认三个旧键）在新凭据加入后立刻 `KeyError: 'HUB_IP'` —— 它断言的正是
「任何凭据在 tailnet 代理生效后被读即红」，说明这道闸门对**新增凭据**也是自动生效的。
已扩为四键并顺手加固两处：`calls` 断言四个键的读取顺序；`captured["hub"]` 断言
HUB_IP（100.64.0.5）**压过** CFG hub_url（故意留成不同的 100.64.0.9，好让「压过」可观测）；
另加一例「HUB_IP 未设 ⇒ 回落 CFG hub_url」。

**门禁**：nn python gate **1238 passed / 3 skipped**（+15 例；ruff + mypy 干净）；
根 `bun run check` **1851 pass / 0 fail**。

---

---

## §13 「云端同机 rollout + PPO」全链路集成测试：一条真链路，两个面板读法（2026-09-17）

**用户指令**：写一个集成测试，确保「云端同机 rollout + PPO」全流程畅通，本地 dashboard
能正常读出云端回传的**每 it 权重与指标**；rollout/PPO 用假节点，不跑实际运算。

新增 `nn-training/e2e/test_cloud_iter_e2e.py`（单用例，**~2.0s**，进门禁 e2e 层；见文末"墙钟"）：

```
训练侧 TrainingLoop._remote_iter(it)     真 build_iter_spec + 真 publish_job（磁盘 IPC）
  → 真 hub-server（127.0.0.1 临时端口，真租约/真账本；单 worker ⇒ race=false 独占）
  → 假云机（本测试线程）：真 /jobs/next 领取 → 真下载 payload/code/ts_code（逐 sha 对账）
      假 rollout（按 argv 逐局写 w{i}/rl_sX_seedY + _rl_report.json，**不 spawn bun**）
      → 真 verify_shards（实产集 == 声明集）+ 真 combine_reports（聚合口径不假）
      假 PPO（换一份权重 + opt tar + agg，**不碰 torch**）
      → 真 validate_result + 真 pack_result_v2（v2 线格式）→ POST result
  → 训练侧 真 wait_job → 真 verify_and_land（三重校验 + 权重原子落位 + opt 解包）
  → 真 _export_weights（归档）→ 真 _record_iteration（iteration 账本）
```

**断言面 = 面板的三个真读者**（python 侧独立重实现其读法，并把口径钉在面板源码的字面量
上——双端锚，同 `tests/nn/schema-fingerprint.test.ts` 的思路）：

| 面板面 | 源码 | 本测试断言 |
|---|---|---|
| 每 it 权重 | `eval-board/ckpts.ts::iterFromCkpt`（`/\.it(\d+)\./`）+ `buildEvalCkptsView` | 归档名解出 iter==7、归档/活动指针字节 == **云端回传**的那份（≠ 本地 init） |
| 每 it 指标 | `server/iters.ts::readIterMetrics` | iteration 行字段**存在且非空** + 逐值对账（winRate 0.5 / score_mean 0.1 / dim_means.kills 0.5 / rollout_sec=节点自报 / ppo_cloud_sec=云真训练秒 / wire.rollout_src==node；M0 计量：hub 实测 `up_bytes`==节点 payload 字节、`down_bytes`==result 体字节、`wire.worker.payload_bytes` 同值） |
| job 账本 | `api/ppo-queue.ts::detectPpoQueueStall` | `job_pending` → `job_completed` 有序、`result/result.json` 与 `claimed` 标记齐、无 `fail.json` |

**为什么单独断言「字段存在」**：`readIterMetrics` 用 `Number(r.x ?? 0)`——写入侧漏一个字段
会被**静默读成 0**（曲线掉零、表格 0% 而不报错）。这是读者**不会**替我们发现的回归，
只有存在性断言能抓。

**失败卫生**：假云机任何异常都 (a) 记进 `node.errors`（主线程先断言它，根因不被超时掩埋）、
(b) `POST /jobs/{id}/fail` —— 真链路上这条让训练侧 `wait_job` 立即带原因收兵，测试红了也
是秒级；训练侧另跑在独立线程 + 45s 限时监督（不会陪 `wait_job` 等满 30min）。

**边界（其余面由既有测试承担）**：push 直推云机 → `e2e/test_push_mode_integration.py`；
真 bun rollout → `tests/worker/test_remote_iter_real_bun.py`（本机无 bun/权重时 skip）；
竞速输家叫停仍是后续项（旧的竞速广播条，§67）。
（**2026-09-23 注**：竞速随下面 P3 整体退役（见 §30），此后续项已消失；§67 本体亦随 2026-09-23 拆分删除。）

**墙钟（首版 6.8s → 现 ~2.0s）**：掐表后最大的那块不是算，是**等**——`wait_job` 的
`poll_sec` 生产默认 **5s**（为隧道抖动设计的节奏），而假云机在 publish 后几百 ms 就把结果
POST 上来了 ⇒ 训练侧仍要等满下一个轮询窗。实测分解：**1.0s** 准备/打包/发布（code.zip 238
文件 + ts_code.zip 340 文件 ~1.4MB + tar.xz payload）+ **5.0s** 轮询窗 + 收尾。
⇒ 加 `fast_wait_poll` fixture：**只**把 `poll_sec` 调成 0.05（`wait_job` 本体全真跑：404 续等、
410 带原因收兵、5xx 退避、超时前 `/status` 二次确认）；真 CLI 解析器 import 提到模块级。
现测 1.99 / 2.00 / 2.08s，占空降到 ~2s（剩下的都是真工作：两包打包 + 真落位）。

**门禁**：nn python gate **1223 passed / 3 skipped**（+1 例）；根 `bun run check` 1851 pass / 0 fail。

---

## §12 产物补传：中途能连上 hub 就自动恢复在线回传（2026-09-17）

**为什么记这一笔**：这是全离线（§11）需求的后半句，也是**第一条「在线能力可选」的链路**
——它之前的每条腿都以「hub 可达」为前提，而这条腿必须**既不影响训练、又能在断网后自愈**。
决策与备选（含六条否决）见 `DECISIONS.md §2026-09-17-goalnn-offline-reconnect-delivery · 全文 → 本文件 §32`。

```
节点每轮：checkpoint 落盘（自洽）→ sync()：探 GET /ping（带 token）
  ├ 不通 / 5xx     → 静默跳过（节流记一行），下轮再试           ← 训练继续
  ├ 401/403        → **本会话停用**补传（D9 会把每轮重试的自己封掉；配置错重试无用）
  └ 通 → POST /offline/artifact（权重+opt+账本行，(run_id, it) 幂等、首写锁定）
            └ 第一次连上时把之前攒的**积压一次补齐**（pending = 磁盘上有、delivered.json 里没有）
hub：<job_root>/offline/<run_id>/it-NNN/{weights.json,opt.tar,row.json} + metrics.jsonl
     + result.json（段末摘要，覆盖写）+ 账本审计事件 offline_artifact / offline_result
```

### 三个必须先说清的判定

1. **探活走带 token 的 `/ping`，不新增无鉴权 `/health`**：探针要回答「我能不能用这条链」，
   只证可达会让「token 配错」在第一次上传 ~1.9MB 之后才暴露，还多一个向公网泄露「hub 在线」
   的端点。
2. **401/403/400/413 = 本会话停用**，不是重试：D9 的闭锁是「同 IP 五次无效鉴权封 3600s」
   （每轮重试 = 自己把自己封掉），且体被拒说明形状不对（版本不匹配），重试一百次也不会对。
   5xx / 网络异常才走「下轮再试」。
3. **补传不是 job**：没有 pending、没有租约、不进待领池（`claimable_job_ids() == []`，测试钉住）
   ——记一条 `job_pending` 会让控制台显示一条永远等不到工人的任务，还可能被别的节点领走。

### 写测试时按以往教训卡的两个真缺陷（都有回归）

| 缺陷 | 不修的后果 |
|---|---|
| 传输异常从 `_post` 冒到 `sync()` 外层 | 外层兜住了异常但**跳过了 `_save_ledger`** ⇒ 本轮已投递的几轮只在内存里、下次会话整批重传（幂等但白焚流量）。修法：异常收在 `_post`，返回状态 0 = 没送达 |
| 账本行自称的权重指纹没与实收字节对账 | 产物目录**内部不一致**（人改过 / 半截写入）的权重会以「hub 上的产物」身份进入 eval/续跑，而真因在几千行日志之外。修法：hub 侧 400 拒收 |

另外两处防护按「不可信输入」对待（hub 端）：`run_id` 是目录名 ⇒ `sanitize_run_id`
（`[A-Za-z0-9][A-Za-z0-9._-]*`、≤64、拒 `..`、**非字符串即非法**，不做 str() 兑底——宽容只会
把「上游传错类型」变成看似正常的目录名）；声明长度超限直接 413（不读进内存）。

### 验证面（本机可跑的）

`tests/remote/test_offline_deliver.py`(16)：接通后落位/幂等/重启续投/**hub 关机期间零影响 + 重连一次补齐**
（核心需求）/坏 token 只试一次不多出网/体被拒即停用/`SYNC_CAP` 分次/传输异常不破记账/
越界 `run_id` 拒收且不落盘/指纹不符拒收/重复投递首写锁定/摘要覆盖写 + 审计/未鉴权 401/超限 413/
`sanitize_run_id` 纯函数/**真 hub + 替身 run_job 的整段集成**（逐轮在跑的过程中到达 hub）/hub 无人
听时整段照常跑完。

门禁：nn python gate **1171 passed / exit 0**；根 `bun run check` **1853 pass / 0 fail**；
dashboard typecheck 干净 + **468 pass / 0 fail**。

### 未做（不写成已做）

① 真云端（Kaggle/Colab）端到端一次——本机没有节点，整条链只在真 HTTP 端点 + 替身 `run_job`
上跑过；② 控制台里显示补传进度（账本 `offline_artifact`/`offline_result` 已在写，读方未接）；
③ push 形态的节点没有 hub 地址 ⇒ 默认不开补传（需要显式配 URL）。

---

## §11 全离线任务包落地：hub 导出 → Kaggle/Colab 上传 → 云机自主跑完（2026-09-17）

**为什么记这一笔**：新增一条「任务可以离线搬运」的交付面（协议外的文件格式 + 两处入口 + 一个
不可信输入的边界）；决策与理由（含四条被否决的备选）见 `DECISIONS.md`
§2026-09-17-goalnn-offline-task-bundle。

### 与半离线（§10）的关系

```
半离线（kind="run"）：hub **在线**发一次 job（计划随 payload）→ 云机自主跑完 → 回传尽力而为
全离线（task bundle）：hub **导出 zip**（计划+课程+权重+动量+代码+TS）→ 人搬上云（dataset/Drive）
                       → 云机 import 后自主跑完 → 产物落 Kaggle output / Drive
                       → **若中途能连上 hub**，自动补传（下一笔；本 § 未做）
```

半离线解决「云机不依赖 hub 也能跑完」，全离线解决「**hub 关机也能开工**」——任务本身不再走网络。

### 形状

```
hub:  run_rl --ppo remote --run-iters N --export-bundle tmp/task.zip
        └ 不训练、不等待：拼 plan + 复用发布链造 manifest（register=False：不记账本/不进待领池）
        └ remote/bundle.export_bundle：task.json 索引（逐件 sha256+字节数）+ README + 六件套
云机: python -m remote.bundle import task.zip --dest /kaggle/working/battle2-<run>
        └ 逐件对账（不符即拒收，一局不跑）→ 铺成可直接续跑的产物目录（it-{it}/ 起点 + ts_code/）
      python -m remote.run_loop --artifacts <dir> --device cuda      # 或 --bundle <zip> 一步到位
        └ code.zip / ts_code.zip 字节走 run_job 的 preloaded（节点无仓、不联网）
产物: it-NNN/weights.json + opt.tar + metrics.jsonl + state.json + LATEST.zip/artifacts.zip
      Kaggle = /kaggle/working（Save Version 即官方打包下载）；Colab = Drive / files.download
```

轮次对齐（整条最容易错的一处）：loop 的 `it` = 包里要跑的**第一轮** ⇒ `plan.start_it = it-1`、
`max_iters = n`（不是 n-1——这里没有「job 自己那一轮」要扣，`args.out` 就是包的起点）。

### 两处按教训卡出来的硬门

| 门 | 不卡的后果 |
|---|---|
| 导入逐件 sha/字节数对账 + zip-slip 拒绝 + magic 校验 | 一次截断的搬运会变成一堆无法归因的怪结果；恶意/损坏成员可在云机上写任意文件（包是人搬来的，最不可信） |
| standalone 入口「代码可用」硬门（`code.zip` 或 `code_cache/<sha>/` 命中） | `run_job` 拿空 base_url 去下载代码，报一个跟真因无关的错（重试/联网都治不了）——改前 `test_run_loop` 的两个用例正是这么红的 |

注意这个门**只卡 standalone 入口**，不卡 `_run_iteration`：半离线轮（hub 发的 kind=run）的代码是
worker 自己那一轮从 hub 下好、已落进内容寻址缓存的——那里没有 `code.zip` 字节也完全正常。

### 验证面（本机可跑的）

`tests/remote/test_bundle.py`(7)：导出→导入的目录形状（起点 checkpoint + opt + TS 树）；改一个字节就
逐件对账拒收；zip-slip 成员拒收且不落盘；拿错包/坏 zip 在读索引这一步停；导出侧三道自检（计划
sha 不符 / 缺 code.zip / 缺 ts_code.zip）；**导入后 `run_standalone` 无网无仓跑到 end_it**
（替身断言 payload 里带了 code.zip 与 ts_code.zip 字节、`base_url/token` 必须为空），再跑一次是
noop（续跑判定认得出同一段，不从 start_it 重来）。

门禁：nn python gate **1154 passed / exit 0**；根 `bun run check` **1853 pass / 0 fail**。

### 未做（不写成已做）

① **自动补传**（用户同一条需求的后半句「中途能连上 hub 就自动恢复产物在线回传」）——设计已定：
每轮 best-effort `POST /offline/artifact`（按 `(run_id, it)` 幂等、首写锁定）+ 轮末
`POST /offline/result`；`GET /health` 轻量探活；连不上静默跳过、下轮再试；产物目录 `delivered.json`
记已投递项（重启后续投）；hub 侧落 `<job_root>/offline/<run_id>/` 并记 `offline_artifact` /
`offline_result` 账本事件；token 走 secret 不进包。② 真云端（Kaggle/Colab）端到端一次——本机无
GPU 节点。③ 控制台入口（导出按钮 / 离线进度显示）。

---

## §10 半离线整段落地：kind="run"（一次领走整段，节点自主跑完 + 产物可打包下载）（2026-09-17）

**为什么记这一笔**：新增一种 job 语义（跨层协议 + 新的执行器 + 新的产物面），并抓到两个真缺陷；
决策与理由（含四条被否决的备选）见 `DECISIONS.md` §2026-09-17-goalnn-halfoffline-run。

### 需求与判据（用户 2026-09-17）

> 「云机从 hub 领到训练任务（课程、初始权重、代码）后，即使本机 hub 一直失联，它也能全程自主
> 完成训练，并以 kaggle/colab 官方支持方式提供产物（每轮权重和指标）打包下载。」

三问已答：**一次领 = 整段**；**逐轮权重 + 指标 + 可续跑**；**不在云上跑评估**（只记训练指标）。

### 形状：kind="run" 是 kind="iter" 的延长，不是 fork

```
hub（哨兵）                                  云机（自主段执行器）
  build_plan → plan.json（对集入参 + argv 模板 + end_it）
  publish_job(kind="run", plan_bytes=…)  ───► payload: init_weights.json + plan.json + ts_code.zip
                                              ① verify_plan_file（sha / 形状 / 全段对集指纹）→ 一局不跑就拒收
                                              ② run_job(it)（与 kind=iter **同一**执行链）
                                              ③ run_plan_job 尾巴：逐轮合成同构 iter job → run_job
                                                 └ 每轮回传的权重 = 下一轮 payload 的 init_weights.json
                                                 └ opt 走 blob_cache（Adam 动量不丢）
                                              ④ 逐轮落产物：it-NNN/{weights.json,opt.tar} + metrics.jsonl
                                                 + state.json + LATEST.zip；收尾 artifacts.zip
  wait_job(timeout=8h)  ◄───── 合并结果（末轮形状 + iters 明细 + it_end + artifacts 元信息）
  verify_and_land（零新代码：三个指纹逐字段对的是本 job 自己）
  run_segment 事件（逐轮指标进控制台）+ it 跳到段尾，照常走本机结算/归档
```

轮次语义的一条硬约束：**段中间那些轮不派发本机 eval**——它们的权重不在本机归档里，用活指针充
`W(it-1)` 就是刚修过的「eval 标签超前一轮」。段尾权重由下一轮（或收官 drain）正常派发。

### 两个被测试抓出来的真缺陷（都已进回归）

| # | 缺陷 | 后果 | 修法 |
|---|---|---|---|
| 1 | `ArtifactStore.start` 用**调用方传入**的计划 sha 做续跑判据，而目录写盘的是另一份格式（hub 走 `dump_plan` 的规范形 `sort_keys=True`） | 新会话拿同一目录永远算不出相等值 ⇒ 每次都被当成**新段**从 `start_it` 重跑；「关掉会话明天接着跑」静默退化成重跑，只有对着日志才看得出来 | 判据改为**写盘之后**对磁盘上的 `plan.json` 算 sha（自描述）；传入值另存 `plan_sha256_declared` 供审计 |
| 2 | 起点快照（`_seed_start_checkpoint`）往 `metrics.jsonl` 写一行（无 agg/report） | 「账本一行 = 一轮、it 唯一」失效，并逼下游用「过滤掉没有 report 的行」绕开——用过滤器掩盖一条本不该写的行 | `checkpoint(..., row=None)` = 只落 checkpoint 不记账；`_combined` 的 report 过滤器随之删掉 |

两个都是**先写测试、后改代码**；`test_standalone_resume_continues_without_duplicate_rows` 就是缺陷 1 的回归。

### 验证面（本机可跑的）

- `tests/worker/test_plan.py`(8)：对集重放逐位一致（rotate / curriculum / seed-rotate 三模式）、
  argv 模板重定向恒等、`PAIR_ARG_FIELDS` 漏字段在**发布期**就红、`pairs_fp` 顺序敏感。
- `tests/remote/test_run_loop.py`(11)：**注入 run_job 替身**跑整条链——替身自己开 payload 验
  `init_weights.json` 的字节（所以「权重逐轮传下去了」不是自报），逐轮 job 与 kind=iter 逐字段同构
  （逐局 stage/seed、`--wver` = 该轮 init 的 sha），合并结果**过 `validate_result`**；预算/上限/重领/
  失败四种停机点都能续跑且账本 `it` 唯一。
- `tests/worker/test_run_segment.py`(12)：段长与等待上限的解析优先级（CLI > courses > rl > 缺省关）、
  `max_iters=n-1` 的区间语义、`publish_job(kind="run")` 把 `plan.json` 放进 payload 且 manifest 记 sha、
  缺计划/缺规格/带本地 shard/缺 ts_code sha 一律拒发、同一计划重发同 job_id、发布结果过协议层校验。
- 门禁：nn python gate（ruff + mypy + pytest tests/ + e2e）**1147 passed / exit 0**；
  根 `bun run check` **1853 pass / 0 fail**。

### 未做（不写成已做）

① 真云端（Kaggle/Colab）端到端跑一次——本机无 GPU 节点，`run_remote` 这条路没跑过；
② 段内**进度上报到控制台**（长段期间 hub 只有等待，逐轮指标要等段尾才可见）；
③ 控制台启动弹窗的 `run_iters` 选项（现只有 rl-config / CLI）；
④ push 传输的等待预算仍 1800s（半离线的自然形态是 pull：Kaggle worker 在会话内长期驻留）。

---

## §9 节点确定性失败带原因回传控制面：`POST /jobs/{id}/fail` + `/result` 410（2026-09-17）

**为什么记这一笔**：这是**跨层协议**新增（新端点、新终局状态、新的失败分类语义），且改了
「失败即终局 vs 逐轮重试」两条既有语义的交界，按 §5 硬规则入账。决策与理由（含四条被否决的备选）
见 `DECISIONS.md` §2026-09-17-job-fail-report。

### 缺口（用户提问暴露，2026-09-17）

云机**确定性**失败（bun 装不上 / TS 运行时取不到 / argv 非法）此前只落在**云机日志**里：

| 链路 | 旧行为 | 训练侧看到 |
|---|---|---|
| pull（worker 轮询 hub） | `worker_loop` 的 `except ProtocolError` 只打一行 `REJECTED … skip (not retried)`——不回传、不还租约 | `wait_job` 等满 **25 分钟**超时 ⇒ 一行「超时」（把能力缺失写成了网络/排队问题） |
| push（hub 推节点） | 节点 `worker_server` 对 failed 返回 **500** | `push_client.wait_result` 把 500 当**瞬时错误**重试到 **1800s** 预算耗尽 |

两条路都白烧一个超时窗口，且重试后通常再撞同一堵墙。

### 改后契约

```
节点判定「这台机器跑不成」
   └─ POST /jobs/{id}/fail  {reason(必填), kind, detail, worker}      # bearer + 活租约须持有人
        └─ fail.json  首写锁定：已有结果不收失败 / 首个原因胜出（原子 tmp+replace）
             ├─ GET /jobs/{id}/result  → 410 + 原因 + fail_kind + fail_detail
             ├─ GET /jobs/{id}/status  → state="failed" + 原因
             ├─ claimable_job_ids()    → 排除（换节点只是重演同一失败）
             └─ 账本                   → job_failed{job_id, reason, kind, worker}
训练侧：wait_job/ wait_result  → 立刻抛 JobFailedError(reason, kind, detail)
        └─ _abort_node_failure    → 第一次就写 gate_verdict: ABORT（真原因入判决）+ 停腿
逐轮重试：publish_job 重发同 job（同幂等键 → 同 job_id）→ 清掉 fail.json（重发即重试）
```

用途边界（写进代码与决策）：**只有确定性失败走这条路**——瞬时失败（网络/5xx）仍走 `release`
回池、不报 `fail`；`CodeChangedError` 刻意不报（它靠重启进程 + 租约回池自愈，报了会把可恢复的
job 钉死）。

### 改动清单（file → 改后行为）

| 位置 | 改后行为 |
|---|---|
| `common/protocol.py` | `FAIL_NAME="fail.json"` / `FAIL_BODY_MAX=64KB` / `JobFailedError(RuntimeError)`（携 `kind`/`detail`，文档写清与 Retryable/ProtocolError 的分界） |
| `hub/server.py` | `store_job_failure`（有结果不收 / 首写胜 / 原子写）+ `job_failure` + `POST /jobs/{id}/fail`（`reason` 必填、体有界、租约同 result）+ `_get_result` 410 + `_get_status` failed + `claimable_job_ids` 排除 + 账本 `job_failed` |
| `remote/hub_client.py` | `report_job_failure`（尽力而为，绝不炸 worker 主循环）；`wait_job` 对 410 与收尾二次确认的 `state=failed` 立即抛；`publish_job` 重发时清 `fail.json` |
| `remote/worker.py` | `except ProtocolError` 分支补回报（带 `worker_tag()`=`host:pid`，多机共用 token 时定位现场的唯一线索）+ `_failure_detail`（traceback **尾段**：原因是最后一帧） |
| `remote/worker_server.py` | failed 响应 **500 → 410**（500 在 `wait_result` 里是「瞬时错误」语义）；`set_error` 记 `kind` |
| `remote/push_client.py` | `wait_result` 见 410 → 立即抛 `JobFailedError` |
| `trainer/loop_steps.py` | `remote_retryable_exceptions()` 收 `JobFailedError`（不进来就会冒泡到 loop_core 通用兜底杀进程）；`_abort_node_failure` 写 ABORT（真原因）+ 停腿，不耗连败配额、不降级；`_push_job_round` 全节点失败时**原样抛**节点失败而非包成 `RetryableError` |
| `dashboard/src/server/api/ppo-queue.ts` | `job_failed`/`fail.json` 不算「排队超时」；账本读法改 **last-write-wins**（旧口径「出现过终局即关闭」会把重发的同一 job 永久当已关闭，真卡住时不告警） |

### 回归与实测

- `nn-training/tests/remote/test_job_fail_report.py`（**9 例**）：端点/校验/租约/首写/410/status/账本、`wait_job`
  **秒级**失败（断言 `<10s`，旧路 1500s）、收尾二次确认也认失败、worker 回报到位、push 410、
  push round 不被包成 RetryableError、**重发清标记**（不清 = 重试永久钉死，故必须钉住）。
- `nn-training/tests/trainer/test_remote_failure_policy.py`（承 `test_remote_degrade.py` 的「去降级版」，本处 +2 例）：`JobFailedError` 首败即 ABORT 且 `_remote_fail==0`、
  不降级、`remote_calls==1`（不重试）；在捕获集合里。
- `dashboard/tests/server-api-ppo-queue.test.ts`（+2 例）：`job_failed`/`fail.json` 不误报；失败后重发又被盯排队。
- 实测（2026-09-17 本机）：整个 `wait_job` 快速失败用例含起服务仅 **0.52s**（预算 25min）。
- 门禁：nn python gate（ruff + mypy + pytest tests/+e2e/）**exit 0**（1112 例）· root `bun run check`
  **1853 pass / 0 fail** · dashboard typecheck + **457 pass / 0 fail** + 三份 bundle ok。

### 未做（不写成已做）

- 真远程轮次的端到端验证（本机无节点可跑）。
- 节点侧 preflight **硬门**（计划 §5.3：bun 版本对账不匹配直接拒单）仍只有记录与日志。

---

---

## §8 M3 rollout 上云落地：新 job kind「一整轮」（kind=iter）＋ TS 运行时打包（2026-09-17）


**为什么记这一笔**：这是本仓**训练架构**层面的新增（新的 job kind、新的传输实体、新的执行位置开关），
按 §5 硬规则入账。方案见 `plan/remote-wire-remediation.plan.md` §5；决策与理由见
`DECISIONS.md` §2026-09-17-goalnn-rollout-on-cloud。

### 开工依据（先把话说清楚：这是**人拍板**，不是门开了）

计划 §6 的原文是「门 1 命中 ⇒ M3 直接留档不做」，而门 1 在 M1 实测里已经命中（`http2` 把
2MiB 上行压到 p50 4.8s，见 §6）。本次开工依据是**用户指令**：目标腿是 TPU 实例
（v3-8 = 96 vCPU），rollout 上云在那里收益极高。即：**门的结论没变，是决策权变了**。
收益前提也照旧：≥16 vCPU 的腿才成立（GPU T4×2 = 4 vCPU 直接否，见可行性报告 §3.3）。

### 改动清单（file:line → 改后行为）

| 位置 | 改后行为 |
|---|---|
| `common/protocol.py` | 新 `kind="iter"`（走 BC 开过的 kind 通道）：追加必填 `ts_code_sha256` + `rollout`；`mode` 红线互斥照旧；`validate_rollout_spec`（argv 白名单 = 只放行 `tools/sim/export-rl-rollout.ts`；`--out`/`--weights` 必须 job 内相对路径；逐局 stage/seed 不重复）；`iter_declared_entries`/`iter_expected_data_fp`（**声明集**的 data_fp，与实产集同一函数两侧各算一次）；result 增 `report` 必填校验（同 BC 分支先例） |
| `remote/hub_client.py` | `pack_ts_code_zip`（`src/**`+`tools/**` 的 `.ts/.jsonc/.wasm`，固定时间戳 ⇒ 内容寻址；**整棵 tools/** 不是只 tools/sim——实测依赖闭包跨到 `../eval/godai-score`）；`publish_job(kind="iter", rollout_spec=…)`：payload **不含 shard**、`data_fp` 用声明集、ts_code.zip 拷进 job 目录、有 opt blob 也仍带 `init_weights.json`（节点要用它跑 rollout）；`verify_and_land` 对 iter 轮按声明集校验（hub 侧无本地 shard 可重算） |
| `worker/iter_rollout.py`（新） | 节点侧执行器：线程池 `bun <argv...>`（cwd = TS 代码根、job 侧路径绝化）→ 逐位校验实产 shard 集 == 声明集 → `combine_reports` 聚合（与本机 rollout 同一个聚合函数）→ 返回 report/shard_dirs/逐局秒数/bun 版本 |
| `biz/iter_job.py`（新） | hub 侧规格构造：**复用** `worker/cmd.build_rollout_cmd`（三导出器 + 课程覆盖 + D14 血缘的唯一拼装点）只换路径，丢掉 argv[0]（本机 bun 绝对路径在云机上无意义） |
| `remote/worker.py` / `worker_server.py` / `hub_server.py` / `push_client.py` | TS 运行时四件套：内容寻址缓存 `ts_code_cache/<sha>`（**已加进 `prune_job_dirs` 豁免名单**，M2 的 `blob_cache` 就是漏了这个）、`/ts-code-sha` 探测、`/jobs/{id}/ts_code` 下载、`428 ts-code-missing` 门、wire 记 `ts_code_bytes/hit` |
| `trainer/loop_steps.py` / `loop_core.py` / `cli.py` | `--rollout-src auto|local|node`（缺省 auto→local）；`_remote_iter` = 整轮上云；node 轮本机**完全不采样**（跳过 `_rollout_phase`，也不预采/不补波）；`_rollout_source()` 读 rl-config（CLI > `courses.<课>.rollout_src` > `rl.rollout_src` > local，D14 血缘：选项永不进 curricula） |
| `dashboard/src/{core,stack,server,web}` | 启动弹窗新增「rollout」选项（本机/上云(节点)/auto）+ 当前生效值；route 白名单（非法 400）；preset 落 `rl.rollout_src`（**字符串域，原样落，不过任何换算**——与 `slim` 的双域相反）；console-state additive |

**回退开关**：`--rollout-src local`（= 缺省；逐字节回到旧行为：本机采样 + 只把 PPO 送云）。

### 安全阀与互斥（配错要响亮，不许静默降级）

1. `rollout_src=node` **与 `--target-transitions` 互斥**（补波要求训练侧反复读本地 shard，而上云轮的
   shard 在节点上、跑完即毁）⇒ 配错即 `SystemExit`；
2. 发布 iter job 时 traj 目录**已有本地 shard** ⇒ 拒发（否则 = 双份采集，且下一轮又会被自己拒绝）；
3. 节点侧实产 shard 集 ≠ 声明集 ⇒ `ProtocolError` 拒收（漏局/多局/`wver` 漂都不会因为重试而变好）；
4. `opt_sha` 有值而 blob 取不到 ⇒ 响亮失败（M2 既有规矩，上云轮同样适用）。

### 控制面迁移清点（计划 §5.4 说的「最容易漏一半的地方」）

| 读取点 | 上云轮处理 |
|---|---|
| 本地采样 / 预采 | loop_core 直接跳过 `_rollout_phase` + `spawn_next_collect`（不是「配成 0」，是**结构上不可能**双采） |
| `rollout_sec` | 用节点回传 `report.elapsedSec`（t_rollout 含「等节点跑完 rollout + PPO」的整段墙钟，拿它当采集时间 = 假指标） |
| `metrics_stats` | **跳过**（shard 不在本地，硬跑只会写一份 `shards=0` 的假精度统计），逐维度口径改由 report 的 `dimMeans/scoreStats` 承担 |
| `_check_quota_incident` | **跳过**（上云轮本地零 shard 是预期，否则每轮喊「检查配额」把真事故淹掉） |
| eval | 零改动（仍在本地 hub 用 bun 跑，权重照旧下行归档） |
| 账本/控制台 | `wire.rollout_src` 落每轮取值；「传输」页已有该列（M0 铺的） |

### 实施中踩到 / 修掉的四个坑（都有回归测试）

1. **`_remote_iter` 绕过了 4xx 立即停腿判据**：上云轮不走 `_remote_ppo_or_degrade`（loop_core 跳过
   `_serial_ppo`），于是 x3-step 事故那种「403 白烧 5×30s 重发同一 job 才死」会重演 ⇒ 在
   `_remote_iter` 里补上同一分类（`fatal_remote_http` → 写 ABORT 判决 + `_leg_abort`）。
2. **`push_client` 的 `428 ts-code-missing` 没置 `need_ts`**：典型场景是「探针说缓存命中、真 POST 时
   缓存已不在」（并发清理 / 两课共享节点），此时 `need_ts` 本是 False ⇒ 一直重发不带 ts 的体、
   白烧满重试预算后整轮失败。与 `code-missing` 的 `need_code = True` 同规。**先复现再修**（§7.1）。
3. **`ts_code_cache` 必须进 `prune_job_dirs` 豁免名单**——否则每轮必 miss，而日志上一切正常。
   这正是 M2 `blob_cache` 的同一个坑，所以顺手把热替换测试的期望集也扩成三棵缓存树。
4. **`pack_ts_code_zip` 的白名单不能只放 `tools/sim`**：`export-rl-rollout.ts` 的依赖闭包跨到
   `../eval/godai-score`（v7 评分口径）。手写「该打哪几个子目录」就是在猜依赖图 ⇒ 打整棵
   `tools/**`，并靠 `test_remote_iter_real_bun.py`（真 bun 真跑）当哨兵。

### 本机验收（能测的都测了）

| 计划 §5.5 条目 | 状态 |
|---|---|
| ① 逐位对拍（节点 shard == 本机 rollout，逐字节 diff） | **已验**：`tests/worker/test_remote_iter_real_bun.py`（真 bun + 真权重 + 真 `pack_ts_code_zip` 解包），同 argv 跑两遍逐文件比对，含 `_rl_report.json` 全字段（除 `elapsedSec`） |
| ② report 等价（winRate/outcomes/ticks 同种子） | **已验**：同上，聚合报告 `totalTicks/totalSamples/outcomes/winRate` 落在单局口径上 |
| ③ 电量账 `up_bytes ≈ 0` | **部分**：payload 确实只剩 `init_weights.json`（单测断言「不含 shard」），但**真远程轮次的绝对值未测**（本机无节点可跑） |
| ④ 可回退 `rollout_src=local` | **已验（构造性）**：非 iter 轮 manifest 不含新键、`shard_dirs` 走原路 ⇒ 逐字节旧行为 |
| ⑤ 协议用例（缺字段拒收 / mode 互斥 / report 校验） | **已验**：`tests/remote/test_remote_iter.py`（51 例）+ `test_remote_ppo.py` 扩 1 例 |

**未做（不写成已做）**：真云机/真远程轮次的绝对值（`wire.up_sec`、每轮墙钟、TPU 腿上的 target ~10s 量级）；
本机也没有跑过「hub + localWorker + trainer `--rollout-src node`」的整条本机闭环（那需要一次真 PPO 轮）。
⇒ 下一步的开门条件：拿 TPU 实例跑 ≥2 个独立 run 各 ≥8 轮，比 `rollout_sec`/`ppo_sec`/`wire.up_bytes` 中位。

### 测试与门禁

新增/扩写：`tests/remote/test_remote_iter.py`（协议 + 规格 + 节点执行器 + ts_code 缓存 + 失败语义 + 控制面两处跳过）、
`tests/worker/test_remote_iter_real_bun.py`（逐位对拍）、`tests/remote/test_remote_ppo.py`（`/ts_code` × `/blob` 两条 GET 端点）、
`e2e/test_push_mode_integration.py`（+5：ts 缓存命中/未命中/428 补传/缺字节响亮失败/真 worker_server 闭环）、
`tests/remote/test_remote_hotswap.py`（豁免名单扩到三棵树）、`dashboard/tests/rollout-src-launch-option.test.ts`（+8）。
门禁：nn pytest+e2e **exit 0**（ruff/mypy 干净）、root `bun run check` **1853 pass / 0 fail**、
dashboard **427 pass / 0 fail** + 三份 bundle ok。

---

---

## §7 远程传输三改 M0–M2 落地：统一计量 + 隧道协议开关 + 协议瘦身（2026-09-17）


**为什么记这一笔**：本笔是**训练架构变更**（云腿线协议 + 校验语义 + 新的运行期开关），按 §5 硬规则入账。
方案与十项验收口径见 `plan/remote-wire-remediation.plan.md`；决策见 `DECISIONS.md` §2026-09-17-goalnn-remotewire-m0m2。
切片提交：**M0 `0bc7a69`**（计量）/ **M1 `fa6a34f`**（隧道协议）/ **M2 `a59b1ef`**（瘦身）。

### 改动清单（file → 改后行为）

| 位置 | 改后行为 |
|---|---|
| `trainer/loop_steps.py`（`_remote_ppo`/`_push_job_round`）+ `biz/events.py` | iteration 事件增 additive `wire` 子字典（up/down_bytes、up/pack_sec、blobs_miss、protocol、edge_ip、slim、rollout_src）；`_wire_from_result` 把 worker 半与 hub 半合成一份账 |
| `remote/worker.py` | result 增 `wire`（payload_bytes/dl_sec/unpack/opt_restore/result_bytes/blob_hits/blob_miss_bytes）；`blob_cache/<sha>` 落盘自身产出的 opt；`prune_job_dirs` **豁免** `blob_cache`（否则下一轮必 miss——实施中踩到的真坑） |
| `hub/server.py` | `/jobs/{id}/blob?name=opt\|ref`、serve payload/收 result 时记 `sent_bytes`/`recv_bytes`、`/admin/net-probe?bytes=N`（鉴权 + 固定种子填充，同 bytes 逐字节相同） |
| `remote/push_client.py` / `remote/worker_server.py` | `/blob-sha?sha=` 探测；`/job` 体默认 v2（BRJ2）+ 4xx 一次 JSON 退路 |
| `remote/{protocol,hub_client}.py` | B1 不打占位 `manifest.json`、B2 不打 `opt_init.tar.b64`、B4 有 opt 时不带 `init_weights.json`；B3 `opt_sha`/`ref_sha` 内容寻址（可选键，`slim=false` 逐字节回旧行为） |
| `dashboard/src/stack/{specs,hub,core/types}.ts` + `server/{actions,api}` + `TrainLaunchModal.tsx` | `cf_protocol`(`http2`|`quic`|`auto`，缺省 http2) / `cf_edge_ip`(4|6|auto) 一路到 cloudflared 命令行；抽出 `cfTunnelArgs` 供两处 spawn 共用；复用旧隧道时**比对登记的协议**，不一致则杀旧起新 |

**回退开关**：`slim`（瘦身，缺省关＝旧字节行为）、`cf_protocol`/`cf_edge_ip`（隧道，缺省 `http2`/`4`）。

### 实测数字（本机闭环，`tmp/m2-smoke.log` / `tmp/m2b-e2e.log`）

| 量 | it1（冷） | it2（同会话） |
|---|---:|---:|
| published = hub.sent = worker.payload | 1,683,776 | 1,403,724 |
| blob_hits / blob_miss_bytes | 0 / 0（首轮无 opt_sha） | **1 / 0** |
| worker 结果体（v2 vs 同内容 JSON） | 1,039,382 vs 1,385,656 | 1,041,907 vs 1,389,026 |

- it2 日志出现 `model/opt 从 opt_init（cache）恢复（Adam 动量延续，D5）` ⇒ **1.19MB 的 opt 整轮没过线**（B3 的设计意图）。
- push 侧 B5：真 `worker_server` × 真 `push_client` e2e 实测 v2 体比同内容 JSON 体小 **>20%**（断言在 `e2e/test_push_mode_integration.py`）。
- 门禁：`bun run check` 1853 pass / 0 fail；`bash tools/githook/nn-py-safe.sh -m pytest nn-training/tests nn-training/e2e -q` 310 pass / 0 fail；`bun dashboard/src/server/build.ts` 三份 bundle 通过。

> 📺 **在哪看**：控制台详情抽屉新增「**传输**」页（`dashboard/src/web/app/panels/WirePanel.tsx`）
> —— 上半是每轮 `wire` 账（上行/下行/打包/blob 未命中/协议/瘦身 + 最近 12 轮走势表，数据源
> `metrics.iters[].wire`），下半是 `tmp/tunnel-ab-*.json` 的 A/B 表（p50/p90/max + 倍率徽章，
> 新→旧）。从此不必翻日志/JSON 才能读到这两组数。

### M1 隧道 A/B 实测（已跑：`hub/tunnel_ab_probe.py`，2026-09-17 本机）

探针自建环境（真 hub-server + `cloudflared tunnel --protocol <p> --edge-ip-version 4` × 每腿一条
quick tunnel），每腿每方向 2MiB × N 发；`loopback` 腿作基线。**每臂 2 个独立 run**（run1/run2 各 5 发，
run3 两臂各 8 发）。原始 JSON：`tmp/tunnel-ab-{1,2,3}.json`。

| 腿 | 方向 | run | n | p50 | p90 | max | p50 吞吐 |
|---|---|---|---:|---:|---:|---:|---:|
| loopback | up | 1 | 5 | 0.02s | 0.02s | 0.03s | 890 Mbps |
| loopback | down | 1 | 5 | 0.03s | 0.03s | 0.03s | 576 Mbps |
| **http2** | **up** | 1 / 2 / 3 | 5/5/8 | **4.84 / 4.66 / 4.85s** | 4.84 / 5.90 / 5.39s | 5.26 / 6.49 / 9.41s | ~3.5 Mbps |
| http2 | down | 1 / 2 / 3 | 5/5/8 | 4.80 / 5.09 / 5.30s | 5.03 / 6.61 / 9.26s | 8.72 / 8.42 / 9.44s | ~3.3 Mbps |
| **quic** | **up** | 2 / 3 | 5/8 | **23.42 / 33.04s** | 25.40 / 36.34s | 43.54 / 49.88s | 0.5–0.7 Mbps |
| quic | down | 2 / 3 | 5/8 | 8.50 / 6.20s | 8.90 / 7.49s | 9.77 / 9.07s | 2.0–2.7 Mbps |

**判定（§3.4 判据）**：`http2` 腿 **p50 明显更快**（上行 4.7–4.9s vs 23–33s，**5–7×**；下行 1.2–1.8×），
且 **8 连发无退化趋势**（run3 上行 3.3–9.4s 抖动，p50 仍 4.85s）；`quic` 腿**复现退化**且抖动极大
（p50 23s 而 max 43.5s）—— 与「ISP 对 QUIC(UDP/443) QoS 降质」的病灶签名一致。
⇒ **决策门 1：命中。** 默认取 `http2`/`edge-ip-version 4` 是对的（即 M1 缺省值）。

⚠ **绝对数不可直接换算每轮耗时**：客户端在本机，请求出一遍家宽、响应回一遍（§2.3 已声明）。
真轮次的传输量约 1.2MB 上 + 0.86MB 下 ⇒ 按本表 p50 约 6–8s（远低于门 1 的 20s）。
真实 payload 形状 + 宿主路径下的绝对值仍需云机确认。

### 实施中发现的坑（同批）

- **本机环境代理会杀死隧道探测**：本机设了 `HTTPS_PROXY=http://127.0.0.1:7890`，而 `NO_PROXY` 只含
  localhost/127.0.0.1/内网网段 ⇒ 打 `https://*.trycloudflare.com` 被丢进本地代理，拿回
  `SSL: UNEXPECTED_EOF_WHILE_READING`（而 cloudflared 日志里 `Registered tunnel connection` 一切正常，
  极易误判成「隧道坏了」）。探针客户端已固定 `ProxyHandler({})` 绕过；**云端 worker 没有这种代理**，
  所以按直连量才是对的。
- quick tunnel 的 URL 在 edge **注册完成前**就写进日志 ⇒ 必须先用 `/ping` 就绪门等它真开始服务，
  否则「连接没建好」会被记成「协议慢」，恰好污染本探针唯一要量的东西。

### B6（xz preset 3→6）已量、**不采用**（2026-09-17，本机，真 payload）

测量口径：`tmp/measure-xz-preset.py` —— 取 `tmp/x3-power/remote-jobs/*/payload.tar.xz`（2026-09-15 那次真
self-node push 训练留下的真 job），解包出真 shard 目录，再调**真** `pack_payload`（`PAYLOAD_XZ_PRESET`
按档位改）。3 份独立真 payload，每份 240 个 shard / 裸 ~270 MB。

| job | preset 3 体积 / 打包 | preset 6 体积 / 打包 | 体积 | 打包耗时 |
|---|---|---:|---:|---:|
| `05cb2d44acd0c2d0` | 1,198,096 B / 3.24s | 1,162,552 B / 9.44s | **−3.0%** | **+191%** (+6.20s) |
| `0cb44569e07c7890` | 1,187,392 B / 3.13s | 1,156,264 B / 9.35s | **−2.6%** | **+199%** (+6.22s) |
| `132f5e1cea7c4e16` | 1,227,432 B / 3.47s | 1,192,388 B / 10.00s | **−2.9%** | **+188%** (+6.53s) |

**判定：不动档位**（实测写进 `common/protocol.py` 常量旁的注释，防止将来重测）。理由：省 ~34 KB，
而按隧道实测 ~3.5 Mbps 那 34 KB 只值 ~0.08s 传输，代价是**每轮关键路径 +6.3s CPU** —— 净亏，
且远低于计划 §4.2 的「收益 <10% 就别做」门槛。解包侧未量到收益（3 份均落在噪声内）。

**副产物：B1/B2/B4 在真数据上的独立验证**（不是合成 shard）：同一批 job 的原盘 payload
（含占位 `manifest.json` + `opt_init.tar.b64` + `init_weights.json`）为 2,045,276 / 2,034,536 / 2,074,996 B，
只打 shard 后为 1,198,096 / 1,187,392 / 1,227,432 B ⇒ **−41.4% / −41.6% / −40.8%**。

### 补记：瘦身开关进启动选项 + 一个真实指标缺口修复（2026-09-17）

**① M2 的 `slim` 现在能在启动训练时选**（计划 §1.4 要求「每个改动都有运行期开关」＋「启动时
提供选项」）。M1 的隧道选项走齐了一条链（config → console-state → route 白名单 → preset → UI →
显示当前生效值），而 `slim` 之前只落了 config 键 + 指标 ⇒ 想 A/B 只能手改 `rl-config.json`，
等于没有「启动时提供选项」这条路。现已补齐同一条链：

| 环节 | 位置 | 行为 |
|---|---|---|
| 类型/双域 | `core/types.ts` `SlimMode` + `CourseConf.slim` + `rl.slim` | UI/console-state 用 `'on'\|'off'`；rl-config **必须** `1\|0` |
| 解析 | `stack/specs.ts` `resolveSlim` / `slimToCfg` | per-course > `rl.*` > 缺省 **on**（与 python `_d("slim",1)` 同口径）；换算只此一个入口 |
| 生效值 | `api/state-view.ts` `modes.slim` | UI 显示「当前生效」，避免「以为改了其实没改」 |
| 契约 | `api/route.ts` preset 白名单 `on\|off`（非法 400） | 与 `mode`/`cfProtocol` 同写法 |
| 落库 | `actions/preset.ts` | `rl.slim = slimToCfg(opts.slim)`（数值域）+ console-state 存 UI 域 |
| UI | `TrainLaunchModal.tsx` 「瘦身」分段控件 | 开 / 关（A/B 对照）；上次选择进 localStorage；当前生效值上屏 |

**② 修的缺口：`wire.protocol` / `wire.edge_ip` 原本**恒为 null***。`_wire_from_result` 读的是
`getattr(args, "remote_cf_protocol", None)`，但 CLI **从未声明这两个参数**（`cf_protocol` 在整个
python 侧只出现在那两行读取处）⇒ M1 §1.4「开关取值必须写进 iteration 事件」实际没被满足：
控制台能显示「此刻生效值」，却回答不了「改用 http2 之后那几轮 vs 之前那几轮」。修法：
`biz/cli.py` 加 `--remote-cf-protocol` / `--remote-cf-edge-ip`（缺省取 rl-config，即控制台回写的键），
`trainer/loop_steps.py` 新增 `_course_cf_tunnel(args)`（与 `_course_push_url` 同口径：CLI >
`courses.<stem>.cf_*` > `rl.cf_*` > None；选项住 rl-config，**永不进 curricula**，D14）。
测试 `nn-training/tests/trainer/test_wire_cf_tunnel.py`（12 例：CLI 声明与缺省、四级优先级、不串课、
旧 args/坏 config 不炸训练、端到端进 wire）。

> ⚠ 修正一条早前的说法：前文表格里「push 侧 B5」的实测与本次均为本机闭环；
> `wire.protocol` 现在才会真的非 null —— 在此之前「按协议分组统计」是做不到的。

### 未做（不写成已做）

- **M2 云机绝对值确认**（≥8 轮中位 `wire.up_sec`）**未跑**。
- **M3（rollout 上云）按 §5.1 门留档不做**：门 1 已命中（`http2` 把传输打到 ≪20s），门 2 要等云机绝对值，
  且 M2 之后上行只剩 ~1.2MB —— 按 `plan/kaggle-rollout-feasibility.md` 的算术已经是负交易。

### 教训

- **验收 harness 是「待修资产」时先修再量**：`smoke_loopback` 盘上没有近期运行痕迹，实际跑起来三处已腐坏（v2 schema 权重文件、21 列 vs 39 列的 METRICS_DIM、`blob_cache` 被 prune）。**它碰的正好是要改的函数** ⇒ 修它本身就是交付物，而不是绕开它。
- **新缓存目录必须同时改 prune 名单**：`blob_cache` 第一版每轮必 miss，就是因为 `prune_job_dirs` 只豁免 `code_cache`——「缓存命中率」类 bug 会伪装成「协议没生效」。

---

## §6 hub-server 重启死锁收口：D9 只当「无效鉴权」的守门人 + 回环永不封禁 + 端口级实例锁（2026-09-17）

**为什么记这一笔**：本笔含**训练基础设施架构变更**（D9 鉴权/闭锁语义、hub 启动串行化），
按 §5 硬规则必须入账。事故现场：hub-server「自动崩溃后手动重启失败」，控制台只报「意外退出」。

### 一、事故链（三层同族问题，一次收口）

1. **封禁连坐**：旧 `_auth_ok` **先查 `is_blocked` 再验 token** ⇒ 一次误封（本机组件用陈旧 token
   连打 5 次 `/ping`）把该来源 IP 的**全部**流量（console 健康检查、训练循环、worker 拉活）403
   一小时；而封禁只住**进程内存**、只能靠重启清除。
2. **回环当替罪羊**：cloudflared 回源把**隧道流量也全归成 127.0.0.1** ⇒ 回环上的失败里混着隧道
   里的陌生来源，对回环封禁 = 整台机器的服务面连坐（用户口径：「本地 127.0.0.1 鉴权失败不要锁地址」）。
3. **重启被自己的守卫挡死**：端口守卫（`_port_guard.ensure_port_free`）是「探测 → bind」的 TOCTOU，
   且 Windows `SO_REUSEADDR` 允许双绑（后启动者静默变僵尸）；旧实例活着占着 8787 ⇒ 新实例被拒 ⇒
   **必须重启才能解封、重启却被自己占的端口挡死**，只能人工杀进程。

### 二、修复（四处）

- **D9 改序**（`hub/server.py`）：先验 token；**合法 token 永远放行**，封禁只拒无效鉴权尝试
  （封禁期内的无效尝试 403，且不再计数/不延长）。
- **回环豁免**（`hub/server.py::_is_loopback`）：`127.0.0.0/8` / `::1` / `::ffff:127.0.0.1`
  上的失败**不计数、不封禁**（`is_blocked` 防御性恒 False）；鉴权边界与 `AUTH FAIL` 审计行不变。
- **原子实例锁**（新 `common/instance_lock.py`，`nn-training/.<kind>.<port>.lock`，按端口键控）：
  拿锁 → 端口探测 → bind；陈旧锁按「持有者已死 / 命令行缺本服务指纹（PID 复用）」接管（指纹可
  给多个），身份读不到则 fail-closed 拒启；锁文件**写不下**（只读 FS）则 fail-open + 响亮告警。
  覆盖 `hub_server` 与 **`worker_server`**（push 端口，经 `remote_worker_serve`，2026-09-17 补）——
  worker 僵尸更贵：HUB 会把 job POST 进一个没人应答的监听端口，表现为推送静默卡死。
  自带安全存活探测（Windows `GetExitCodeProcess`——**不复用** `worker/train/loop_util._pid_alive`，后者
  在 Windows 走 `os.kill(pid,0)`＝`TerminateProcess` 会杀持有者；该隐患已于同日单独修掉）。
- **控制台侧**：启动前 `reclaimPort` 回收端口幸存者（`stack/hub.ts`，接在 hub/selfNode）；
  「停止 trainer」释放本课 run_rl/run_bc 锁且**先核验进程身份**再停存活持有者
  （`launch/cli.ts::releaseTrainerLock`）。**`workerServe` 路径故意不接 reclaimPort**：
  worker_server 可能在跑数小时的 PPO job，`/ping` 失败就回收它 = 炮掉在途 job；该路径
  会先复用健康的幸存者，不通时锁会响亮拒启并指向日志（含持有者 PID），交人工处置。

### 二补、隧道来源还原（B，用户点名「确认隧道来源到底该不该计数/封禁」）

**背景**：回环豁免（2 号修复）把隧道入口一并豁免了 —— cloudflared 回源把隧道流量全归成
`127.0.0.1`，于是隧道侧**只 401、不计数、不封禁**，等于对公网暴露面零封禁（D9 只对 tailnet 直连 IP 有效）。

**决定 = B**（方案对比与 C+D/E 被否的理由见 DECISIONS 同条）：`hub/server.py::attributed_source(peer, cf)`
—— **只在「TCP 对端是回环」时**采信 `CF-Connecting-IP`（须是合法 IP 字面量且非回环值）⇒ 按**归因 IP**
计数/封禁；其余（无头 / 头非 IP / 头写回环值 / 对端非回环）⇒ 归因 TCP 对端。直连（tailnet）对端
**只认对端 IP**：那台机器能自己写任何头。审计行带上 `peer=` / `src=` / `via=cf|peer`。

**为什么不需要再加「全局退避闸」**（C+D，曾被列为首选）：退避的收益完全建立在「封禁不可用」之上，
B 一生效就重复了；而 B 若失效（头可伪造），最坏后果**两条都良性** —— ① 轮换头值 ⇒ 拿不到封禁，
退化为回环豁免（不会更差）；② 伪造 tailnet 某 worker 的 IP ⇒ 那只拒它的**无效鉴权尝试**，它带
正确 token 的请求照常放行（改序使然）⇒ 不是对合法对端的 DoS。零收益增量 + 要给每条合法路径加一条
延迟分支 ⇒ 不做。

**未实测假设（登记待验）**：CF 边缘**会覆写** `CF-Connecting-IP`。仓里无 CF 头读取先例、quick tunnel
无 ingress 配置、沙箱无网络 ⇒ 无法离线验证。**实测法（2 分钟）**：向隧道发一次带伪造头的无效鉴权
（`curl -H 'Authorization: Bearer wrong' -H 'CF-Connecting-IP: 203.0.113.7' https://<隧道>/ping`），看
`hub-server.out` 的 `AUTH FAIL` 行 `src=` 是伪造值（⇒ 可伪造，回退 = 删 `attributed_source` 的 cf 分支）
还是真实公网出口 IP（⇒ 假设成立）。**预登记的失效后果**见 DECISIONS 同条，两条都良性。

**访问日志也补上来源**（`log_message`）：回源流量原本全写成 `[hub-server 127.0.0.1]`，正是本次事故
排查的最大阻雾（分不清「本机组件」与「隧道里的陌生人」）；现在归因到 `via=cf` 时写成
`[hub-server 127.0.0.1 src=<真实 IP> via=cf]`，本机组件与直连对端逐字保持旧格式（不加噪）。
`log_message` 只打非常规事件，不刷屏；`self.headers is None` 的早期错误路径有护栏。

**回归**：`nn-training/tests/hub/test_hub_auth_d9_order.py` 11 → **19 例**（归因矩阵 / 隧道源 5 次封禁第 6 次
403 / 被封归因 IP 持合法 token 仍放行 / 本机无头组件仍豁免 / 直连对端自带头不算数 / 伪造头无害 /
访问日志带 `src=` 及两个负例 / `headers is None` 不抛）。
A/B 行为取证（`tmp/cf-red-behavior.log`，detached worktree 跑修复前代码）：
`PRE-FIX: 5 次回环+CF头 无效鉴权返回码 = [401,401,401,401,401]`、`is_blocked(203.0.113.7) = False`、
`_auth_fail = {}` ⇒ 隧道入口确实零计数。

### 三、教训（可迁移）

- **「活着但不健康」的进程是重启链路的头号敌人**：所有自我守卫（端口/单实例锁）都必须能区分
  「真双开」与「上一代残骸」，否则守卫本身变成死锁的一环。判据顺序一律：**存活 → 身份核验 →
  接管/拒启**，身份读不到就 fail-closed 且**响亮打印**（不静默共存）。
- **惩罚性状态机只能惩罚「确定恶意」的那一类**：把合法流量与可疑流量放在同一个计数器里，
  在共享来源 IP（回源/代理/NAT）下必然误伤整机；封禁的作用面必须比鉴权边界**更窄**，不能更宽。
- **取证纪律**：401/403 永不静默（2026-09-16 已立），且审计行必须写「不计数/不封禁」这类**语义**
  说明——否则下一次排障会把「回环不封禁」误读成「封禁失灵」；同理，一旦「对端」不再是封禁对象，
  审计行必须同时打印 `peer=` 与 `src=`——只打一个会让「封的是谁」永远无法事后重建。
- **一次收紧会开出新的口子，必须回头补上**：改序（A）与回环豁免（B）都是「减误伤」，但 A 把封禁
  面从「来源 IP」缩到「无效尝试」、B 又豁免了隧道整整一侧 —— 每一步都对，合起来却让公网入口
  零封禁。这就是 B（2026-09-17 追加）存在的原因：**每次放宽都要重新问一遍「那么谁在守门」**。

### 三补、存活探测的 Windows 隐患收口（同日补修，用户点名）

- **隐患**：`worker/train/loop_util.py::_pid_alive` 在 Windows 侧一直是裸 `os.kill(pid, 0)` —— Windows 上
  那不是探测而是 `TerminateProcess(handle, 0)`：`acquire_lock` 判「锁持有者还活着吗」的**只读查询**
  会直接把持有者杀掉（最坏：打死正在训练的 trainer），而 `except Exception → False` 还会把
  「我杀了它」记成「它本来就是死的」，双开护栏静默失效。`run_rl._runrl_pid_alive` 早期就因这条
  隐患不复用它（自己写了安全分支），loop_util 侧因此露了很久。
- **修**：两处同口径 —— Windows 分支走 `GetExitCodeProcess == STILL_ACTIVE`，并补 `pid <= 0 → 不活`
  护栏（POSIX 上 `os.kill(0, 0)` / `os.kill(-1, 0)` 命中**进程组**、实测成功，会把残缺锁文件里的
  0/-1 当成活人持有 ⇒ 同名课永久拒启）。三处同源：`loop_util` / `run_rl` / `common.instance_lock`。
- **回归**：`nn-training/tests/common/test_pid_probe_windows_safe.py`（6 例）——注入假 kernel32 + 监视
  `os.kill`，断言 Windows 分支**零 os.kill**、退出码语义、句柄不泄漏、POSIX 分支不变、残缺锁可清理，
  外加一条行程门禁（三处探测必须保留 `os.name == "nt"` 分支）。
  A/B：修复前红 —— `AssertionError: train.loop_util._pid_alive: Windows 分支不得调用 os.kill，实际: [(pid, 0)]`。
  ⚠️ 坑：伪装 Windows 时 `os.name="nt"` 必须**只在探针调用期间**生效并先于异常还原，否则
  `pathlib` 会把路径解析成 `WindowsPath`，pytest 在报错/cache 阶段直接 INTERNALERROR。
- **同类待收口**：`remote/notebook_runtime.py::_pid_alive`、`tools/tmp-clean.py`（同名写法，未动）。

### 三补二、存活探测唯一化 + 隧道 metrics 端口闸（2026-09-17 第三批，用户点名的两个收口）

**存活探测唯一化**（`nn-training/common/pid_probe.py`，新增）：18 小时内同类隐患在 3 个不同文件各自
踩过一次——`loop_util` 裸 `os.kill`（会杀锁持有者）、`notebook_runtime` **嵌套闭包**+裸 `os.kill`
（不可测，且用来判断 bootstrap 已起的 `serve_pid` 是否还活 ⇒ 在 Windows 上会把 worker_server
直接杀掉）、`tmp-clean` 缺 `pid<=0`（残锁里的 0/-1 命中**进程组**⇒ `training_running()` 恒真 ⇒
运行目录永远不再收敛，实测 `_pid_alive(0) = True`）。根因面 = 「每加一个调用点就多一份可漂移的
实现」，故收敛为**唯一实现** `common.pid_probe.pid_alive`（stdlib-only 顶层模块，与 `common.platform_utils` 同层，
`remote/` 与 `train/` 都直接 import 它——两方向都不能反向依赖对方的包）；四份具名薄壳全部委托；
**唯一保留副本** = 仓根 `tools/tmp-clean.py`（根级开发工具不依赖 nn-training 布局），契约由源码门禁守。
门禁升级：`test_pid_probe_windows_safe.py` 现在把**六处入口**放进同一组断言，并用 AST 断言
`nn-training/` 里真调用 `os.kill(pid, 0)` 的文件**只有 `common/pid_probe.py`**（AST 而非字符串：新写的
docstring 到处在讨论这个坑，且 `os.kill(pid, 15)` 是**故意发的信号**、不属本不变量）。

**隧道 metrics 端口闸**（`dashboard/src/stack/hub.ts`）：cloudflared 是**第三方二进制**，没法在
它内部装实例锁（hub/worker 那层是 python 自己拿 `O_CREAT|O_EXCL`）⇒ 控制台侧回收是它**唯一**的
一道闸。`stepCloudflared` 在 spawn 前 `reclaimPort(metricsPort)`（与 hub/selfNode 同族），
堵住 `supersedeSlotTunnels` 看不见的幸存者（孤儿/登记丢失/控制台重启竞态）。metrics 端口既是
`--metrics` 的 bind 目标、又是 `/ready` 的探测目标，被占着会**同时**造成「新隧道 bind 失败」与
「就绪读数读自旧僵尸」；后者另加**就绪归属**：`core/proc.ts::portOwnedBy(pid, port)`
（唯一实现，早期叫 `tunnelOwnsMetrics`，因 hub/worker 也要用而改成中性名），就绪 = 「本进程持有
该端口 ∧ /ready 200」。

### 三补三、就绪归属推广到监督器（2026-09-17 第四批，用户点名「监督器那条路径也要」）

`ProcSpec` 新增可选字段 **`ownsResource?: (pid) => Promise<boolean>`**，三处声明：
`hubServerSpec`（hub 端口）、`cloudflaredSpec`（metrics 端口）、`workerServeSpec`（push 端口）；
**监督器**（`server.ts::restart`，变更检测重启）与**启动步骤**的就绪判定都变成
「`ownsResource`（未声明 = 不阻塞）∧ `healthy()`」，未就绪时日志点出归因。

为什么监督器同样需要：它杀旧 pid 后紧接着拉起同一条 spec，若新进程 bind 失败
（EADDRINUSE / python 侧双监听守卫拒绝）**早已退出**，而端口上的旧实例照样答 `/ping` / `/ready`
⇒ 监督器把**僵尸的 200 记成「重启成功」**：账本写新 pid、实际服务的是旧进程 —— 这正是
hub-server 重启事故的相位（账本 pid ≠ 真在服务的那一个）。

**实现时发现并修掉的语义漏洞**（记一笔，避免以后重蹈）：`portOwnedBy` 最初把「占用者清单为空」
一律当成「探测不可用 ⇒ 不判死」——但**没人监听**时 lsof/netstat 也返回空，于是「新进程已死」
会被判成「归属 OK」。现用 TCP 探测二次区分：没人监听 ⇒ **false**（要抓的就是这个）；
有人在监听但列不出归属 ⇒ **true**（工具缺失不该让所有组件启动失败）。测试里就有一个真监听
用例把它担住了（hub 端口无人监听 ⇒ `hub.ownsResource!(child.pid) === false`）。

**保留的刻意选择**：监督器重启路径**不接** `reclaimPort`（它杀的是账本里确切 pid、紧接着拉起
同一 spec，无孤儿窗口；kill 失败时回收也一样杀不掉）——只核归属。

### 四、验收

- `nn-training/tests/hub/test_hub_auth_d9_order.py`（11 例）、`nn-training/tests/common/test_instance_lock.py`（9 例，
  含真进程顺序双启被拒 / 同时三启恰好存活一个）、`dashboard/tests/trainer-lock-release.test.ts`（13 例）。
- A/B 取证：detached worktree 对 HEAD 跑新测试 → 红（`assert 403 == 200`；日志里 127.0.0.1 被 BLOCKED）。
- 第三/四批（存活探测/隧道闸/就绪归属）：`test_pid_probe_windows_safe.py` 6 → **8 例**、
  `dashboard/tests/training-port-reclaim.test.ts` 6 → **15 例**（含 `ownsResource` 声明门禁、
  监督器接线门禁、`portOwnedBy` 空清单两义、真监听下 `hub.ownsResource` 判 false）；A/B 红：worktree 对 HEAD 跑新测
  6 红（含行为级 `tmp-clean._pid_alive(0) = True`），cloudflared 侧 HEAD 上既无 `reclaimPort`
  也无 `tunnelOwnsMetrics`、就绪判定是裸 `tunnelEdgeReady`。门禁：nn python gate（205 源文件）✓、
  `cd dashboard && bun run typecheck && bun run test`（406 例）✓、`bun run check`（1849 例）✓。
  ⚠️ 本批 gate **首跑红过一次**：`tests/remote/test_remote_ppo.py::test_hub_server_auth_and_job_lifecycle`
  报 `Con…`（连接错误）——单跑该文件绿、`--maxfail=99` 单跑绿、重跑全量 gate 也绿 ⇒ 满编 `-n 4`
  下的**负载型 flake**（同 §313 已归档的那一类），与本次改动无关（日志已删，仅存档此判定）。
- 门禁：`bash tools/githook/nn-python-gate.sh` ✓；`cd dashboard && bun run typecheck && bun run test` ✓；
  `bun run check` ✓。决策记录：DECISIONS §2026-09-17-hub-restart-deadlock-hardening · 全文 → 本文件 §32。

---

## §5 BC 训练整合进 云-HUB-LAN：kind=bc 第二任务类型全链（2026-09-13，用户指令五步）

**目标**：BC 从本地手工流程（export-godai-labels + worker/train/bc.py 手工串）升级为与 PPO 同构的
分布式管线：控制台启动 → LAN 集群生成语料 → 云机 poll/接收任务训练 → 权重回传归档。
设计：`plan/bc-cloud-integration.plan.md`；**全部复用既有管线，只加任务类型，不建第二套体系**。

- **协议（common/protocol.py）**：manifest 可选 `kind`（缺省 "ppo" wire 兼容）；bc 免必填
  reward/γ/λ、追加必填 `arch`、mode 红线 "bc"（串型互斥）；bc result 校验走 `metrics`
  （无 agg）。幂等键/job_id/data_fp 公式不变（bc `init_weights_fp` 恒 "bc"）。
- **云端（remote/worker.py::_run_bc_job）**：run_job 在 code 守卫后按 kind 分叉——D14 血缘
  校验共用 → import `worker/train/bc.py::train`（code.zip 已含 nn-training 全部 .py）→ BC 权重
  （版本化归档字节）+ metrics 回传；cuda-dp→cuda、tpu 拒收；`--echo` 占位回传。
- **HUB 客户端**：publish_job 增 `kind/extra`，init_weights_path 可选（bc 不拷 init 文件）；
  `iter_bc_shard_dirs` + `verify_and_land_bc`（data_fp 重算/commit 对账，无 opt tar）。
  push 模式零改动（worker_server 同 normalize/run_job）。
- **LAN 语料（mode=bc）**：新导出器 `tools/sim/export-godai-bc.ts`（单局复用
  export-godai-labels.exportGame 纯函数 → npyBytes 内存序列化 → BCV2 容器；wins-only 败局
  = `kept:false` 空容器合法结果）；agent `/v1/task` 收 mode=bc（免权重桶）、ping 加
  `bcSupport` 能力位（fail-closed，旧 agent 不派）；入 codehash-files.txt（升级波）。
  `common.distribution`：BC_SHARD_FILES/validate 分支/fetch_task wins+nearMissTimes 透传。
- **派发（biz/bc_dispatch.py）**：紧凑调度器——bcSupport 探活门 → (stage,seed) 队列 →
  节点槽位线程 → fetch_task(mode=bc) → 落盘 `<traj>/bc-data/it{r}/bc_s{stage}_seed{seed}/`
  （manifest 补 course_fp/corpus_fp 血缘）。无竞速（语料不需要最快者胜）；局失败重试一次。
- **BC 课程（biz/bc_config.py + curricula/*.bc.jsonc）**：独立文件种类（RL CourseConfig
  extra=forbid 不兼容、mode/gates/schedule 全不适用）；level 引用复用关卡抽离语义；
  `bc_corpus_identity_fp`（env+corpus 参数；train 超参刻意排除）；轮 r 种子
  `[1+(r-1)*seed_rotate, …]`（§15.1 轮转）。首课 **bc-c4.bc.jsonc**（level=arena4，
  student/60ep/wins-only/near-miss 3×，value_coef=0——`docs/nn/legacy.md` §20 M3 教训）。
- **编排器（trainer/run_bc.py，torch-free）**：per-course run_bc 锁；账本 `bc_round_completed`
  断点续跑；语料补采 → publish(kind=bc) → push/hub 等待 → verify_and_land_bc →
  backup_weights 归档（`nn-training/weights/<prefix>/<prefix>.it<N>.<ts>.json`）+
  WEIGHTS.md 行（torch-free 复刻）；bc-data 旧轮收敛。--smoke：1 局/max_ticks≤300/
  epochs=1 真一轮，落位即作废（`weights.smoke.json` scratch、不归档、账本零污染）。
- **控制台**：`.bc.jsonc` 全链认课（validateCourseArg/discoverCourses/setCourse/
  sanitizeViewCourse）；BC 课程复用 trainingLoop 组件键 → `bcLoopSpec`（trainer/run_bc.py，
  哨兵含 remote 四件套）——启停/监督/退出看门狗零改动；startBcLoop（无 BC 种子播种）；
  smokeTrainBc 三里程碑预演（published job → weights landed → BC SMOKE PASS，伪节点
  **真 BC 训练**非 echo）。
- **E2E 冒烟 PASS**（本机全链实测）：self 节点采语料（arena4 单局）→ push 发布 → 伪 GPU
  节点真 BC 训练（student 67.5K params，1 epoch，2.8s）→ 回传 → verify_and_land_bc 落位 →
  作废退出。回归：nn-python-gate 相关子集 162 绿 + `bun run check` 绿。
- **踩坑三则**：① 单 shard 语料 shard 级切分把全部样本划进 val（train=0 → DataLoader
  num_samples=0 崩）——`make_loaders` 回退样本级切分（test_shard_split 回归锁）；② smoke
  300 tick 内不可能 wins → smoke 关 wins_only；③ agent 结果缓存键不含 wins/nearMiss——
  smoke 轮用独立 iterId 命名空间（`-smoke` 后缀）防缓存回放假结果。
- **运维注意**：LAN 远端节点需 git pull 升级后才有 bcSupport（push 合并后人升）；升级前
  bc 语料只由 self/已升级节点承担（fail-closed 不污染）。

---

## §4 云端停机机制（2026-09-11，用户指令：停机 = 停云端省 GPU 配额，本地进程都不停）

承接 `docs/nn/training-stack.md` §1 的"未决"：§385 只修了 G13 口径，停车仍不省云配额。用户确认语义后落地（DECISIONS §2026-09-11-nntrain-cloud-halt · 全文 → 本文件 §32）：

- **hub**：`/admin/workers/{halt,resume,status}`（Bearer 鉴权，volatile）→ 置位后 `/jobs/next` 下发 `{"halt":true}`。
- **worker**：收到达令即干净退出（keepalive 停、cell 走完）——省配额的有效动作止于"worker 停 + 不再轮询空转"；
  Kaggle/Colab 无 release API，session 释放需手工断连或到 9h 上限（tpu-probe 调研，横幅文案如实写明）。
- **console**：exit-watchdog 在 TrainingLoop 死亡（含设计内停车与崩溃）时自动发 halt（幂等），
  console-state `cloudHalt{at,reason}` 持久化 → 顶栏红色横幅 +「恢复云端」按钮（另提供手动 `cloud-halt`/`cloud-resume` 动作）。
- **验证**：test_hub_workers_halt_flow（hub 侧 401/halt/resume）/ worker_loop halts（worker 退出）/
  poll_job 上浮 halt / cloud-halt.test.ts（幂等跳过、失败不写标、恢复清标）。
- 恢复路径：删停机标记 + hub resume 后，**必须重启云端 worker 会话**才重新入队（横幅明示）。
- **修订（2026-09-11 用户确认"停机≠省配额"）**：worker 退出≠云机释放——Kaggle/Colab 宿主会话不因此停止计费
  （Kaggle 无释放 API、Colab 空闲约 90min 才回收）。真释放只发生在：① Colab 部署下 halt 达令触发
  `google.colab.runtime.unassign()`；② 人工断开。横幅/动作文案改为**诚实警告**（配额照烧→必须人工断开），
  不再声称"省 GPU 配额"。测试断言同步（非 Colab 路径必须出现"手工断开"提示）。
- **最终语义（2026-09-11 用户五条，DECISIONS §2026-09-11-nntrain-cloud-halt-final · 全文 → docs/nn/training-stack.md §25）**：停机=发布"停机命令"
  而非杀 worker——{halt} 随 /jobs/next 同发（有任务同批、空闲单独）；worker 停机过渡**尝试一次**真释放
  （Colab unassign / 其余提示人工断开），**不退出、照常执行任务**（云机不闲置）；halt 清除复位。
  console-state cloudHalt 双态 halted/recovered：红横幅=停机中（含"停不掉继续干活"状态）；灰横幅=曾停机已恢复
  （保留历史，TrainingLoop 重启或手动恢复触发）；本地组件全程不动。

---

---

## §3 四项监控修复落地 + PPO job 竞速模型（§343）+ it24 孤儿租约事故复盘（2026-09-06）

§2 的三处发现（+ backup_prefix 第④项）经用户拍板「修全部问题」后全部落地，
回归测试 nn-training/tests/worker/test_rl_remote_fixes.py（6 项）+ 全量 pytest 312 绿：

### 3.1 修复清单（DECISIONS §342）
1. **lr 折算**：`trainer/loop_steps.py _course_iter` 把 `sch['lr']` 同步折进 `args.lr`
   （remote 模式经 publish_job → manifest → worker Adam 生效）。实战影响：it24–35
   本就该 1.5e-4（绝对 iter 查表），修复的实战价值是 **it36+ 精调段正确降到
   5e-5**（消除 3 倍超速 + 无 KL 惩罚叠加风险）。
2. **dup shard 退场**：`trainer/dispatch.py` dup-settle 分支退役输家副本目录
   （`_dir` 目录名归一化兼容 local wave/远程 shard 两形态）；`remote/hub_client
   .iter_shard_dirs` 同名去重兜底（manifest mtime 最早者胜）。it24 实测：发布
   retire 2 份残留，`shards=150` 与 expectedGames 平，UserWarning 消失。
3. **EVAL_SEEDS 扩 100**：`biz/eval_local.py`。it25 起评估 100 局（CI ±13pp →
   ±10pp 内），旧 20 seed 前缀不变保持可比。
4. **backup_prefix/backup_dir 按课程生效**：归档落 `nn-training/weights/p4-onset/`。

### 3.2 §343 竞速模型（用户指令，详细权衡见 DECISIONS §343）
PPO job 分发从「租约独占」改为「竞速广播」：`/jobs/next` 对所有轮询者广播同一
open job，先回传结果者胜（store_result 首写锁定，迟到 409 丢弃），结果落盘未
验收的 job 从池中剔除。租约/心跳降级为兼容路径不再参与调度。动机 = it24 事故：

### 3.3 it24 孤儿租约事故复盘（08:45–09:20）
- 时间线：08:45:40 发布 it24 → 3s 后旧 Kaggle 会话领取 → 用户家庭网络断 2–3min
  → Kaggle 页面停更，用户重载页面 → 旧 worker 进程死亡，**租约独占下 job 被锁
  满 30min**（孤儿租约）；trainer `wait_job` 同为 30min 超时 → 09:15:45 超时 →
  iter_error → 幂等重发同一 job → 继续等待。断网期间 trainer 侧 502/URLError
  均被 §1 加固的重试吞掉（设计生效），零数据损失。
- 应急处置（已做）：hub_server 仅重启（租约纯内存态即清零，隧道/TrainingLoop
  不动，Kaggle 的 HUB_URL 不变）→ 自愈从 30min 压到即时。
- 根治（§343 已落地）：竞速模型下「断连重连」零等待——重连的 worker 立即重领
  同一 job 重算，不存在孤儿租约概念。
- **Kaggle 侧操作指引**：页面停更 ≠ worker 死了，先看 cell 状态；重载/重跑
  worker cell 安全（幂等键 + 首写锁定兜底）；worker 代码经 code.zip 每任务下发
  （GET /jobs/{id}/code），notebook 只需保持轮询 cell 运行，无需改代码。
- 监控教训：hub-server.out 的请求时序（payload 下载 / heartbeat / result POST）
  是判断「worker 活没活」的最直接证据——heartbeat 绝迹 + result 恒 404 = 租约
  孤儿，而不是 PPO 慢。

---

## §2 p4-onset 首日监控：lr 调度在 remote 模式未生效 + 重复 shard + 评估截断（2026-09-06，监控发现，待处置）

监控 06:21–08:11 远程推架构首跑（it1–10 完成，it5/it10 两次评估）。训练本身健康
（KL 0.0905→0.0077 单调收敛、熵 0.36 带稳定、value 6.2→2.6），it8 误熔断已由
F4/DECISIONS §339 修复（ENT 改相对崩塌语义 + ent_peak 基线继承，热启动课程自动
豁免，不会复发）。以下三处为监控新发现：

### 2.1 ppo_schedule 的 lr 三段表在 remote 模式下全程未生效（重要，待用户拍板）
- 证据链：`trainer/loop_steps.py _course_iter` 只把 `sch['lr']` 写进 `self._opt.param_groups`
  （remote 模式 hub 侧无 optimizer，静默跳过）；`publish_job(..., lr=float(args.lr), ...)`
  传**静态** `args.lr`，全库无 `args.lr =` 赋值点；worker 侧 `remote/worker.py:531/538`
  以 `Adam(lr=manifest["lr"])` 建 optimizer。日志双印证：每轮打
  `[course] ppo_schedule@itN: lr=0.0003`，而 iteration 事件 lr 恒 0.00015
  （`biz/events.py` 写 `args.lr`）。
- 影响：it1–35 实际恒定 lr=1.5e-4——warmup 段（≤15，设计 3e-4）只有一半学习率；
  **it36+ 精调段（设计 5e-5）将 3 倍超速**，phase3 又 kl_coef=0 无 KL 惩罚，风险最大。
  kl_coef 经 `args._kl_coef` + manifest **生效**；`kl_cap` 仅 stream 路径消费
  （remote 强制 stream=0 ⇒ **本模式不接线**，打包≠生效；见
  DECISIONS §2026-09-15-goalnn-kl-cap-unwired · 全文 → docs/nn/experiments.md §33）。
- 按 ~2.2 min/iter，it36 约 1 小时内到达。选项：(a) `_course_iter` 把 `sch['lr']`
  同步折进 `args.lr`（一行改动）+ 重启 resume 续跑，it12 起与课程表对齐，
  it1–11 半速段记为既成事实；(b) 维持恒定 1.5e-4 跑完并改课程注释。属实验语义
  变更（AGENTS §15.5），由用户决定。

### 2.2 同 seed shard 双份落盘（dist/<node> 与 wNN 各一份，内容不同）
- 每轮 0–7 个 seed 在 `it{N}/dist/<node>/` 与 `it{N}/wNN/` 各有一份完整 shard
  （it3=7、it4=3、it5=4、it6=4、it7=3、it8=2、it10=1、it11=1；it9 本地-only=0），
  两份 obs sha **不同**（同 seed 同 wver 本应逐字节同——指向跨节点 agent 版本差，
  参数 AGENTS §16.6）。机制高度疑似 tail fan-out 竞速的迟到副本：败者已被拒绝
  结算却仍写盘共存（`trainer/dispatch_queue.py` `docs/nn/legacy.md` §21 修的是误回队，未管盘上残留）。
- 发布端 `remote/hub_client.pack_payload` 对重复 arcname 写 zip → zipfile
  UserWarning 刷屏；worker `unpack_payload` extractall 同名后者胜（排序保证 wNN
  在后）→ 实训只吃 150 个唯一 dir 的一份拷贝，**无双计**，但 payload 虚胖、
  账面 shards=151–157 与 expectedGames=150 不平。修复方向：结算后 retire 输家
  副本的盘上目录。

### 2.3 贪心评估被 EVAL_SEEDS 常量截断为 20 局（配置 100 局不生效）
- `biz/eval_local.py EVAL_SEEDS = (860001, 860002, *range(860003, 860021))` = 20 个
  种子；`trainer/eval_dispatch.py:107` `EVAL_SEEDS[:n_seeds]` 把课程
  `eval_games_per_stage: 100` 静默截成 20。20 局胜率 95% CI ±13pp——it5/it10 的
  10%（2/20）与起点 p1-ep60 的 14%（100 局）统计上不可区分，阶段判断目前只能靠
  20 局粗评 + rollout 采样胜率双低通道。

### 2.4 其它观察（备忘）
- 备份正常但课程 `backup_prefix/backup_dir` 未被采用：`trainer/loop_steps.py:458` 统一
  用模式前缀 `rl-weights` 落 `nn-training/weights/rl-weights.itN.*.json`
  （it1–11 全部已归档，权重安全）。
- it9 低谷（winRate 2.7%、128/150 超时、熵 0.246）归因：重启窗口内 mac 升级重启、
  a95/a97/a98 codeHash mismatch 被排除 → 150 局全本机采集（rollout 132s vs 常态
  40–66s）。it10 恢复 6.7%，it11 起全舰队回归。若 it11+ 超时占比仍 >50% 则需另行归因。
- it1 的 samples=68002 / mean_ret 8.0 为陈旧 shard 混入（resume=150，昨日多次失败
  尝试的同 init 残留）——趋势判断从 it2 起。
- 超时占比 ~45% 印证课程注释预判（max_ticks=2400 对 4 敌偏紧，后续重标定项）。
  走势数据：tmp/p4-onset/training_log.jsonl 与 eval_log.jsonl。

---

## §1 远程链路冒烟预演：worker --echo + TrainingLoop 作废轮（2026-09-05，DECISIONS §340）

用户拍板：不建虚拟课程——TrainingLoop 跑**真课程**，伪 Kaggle（echo worker）回传 init
权重并带 smoke 标记，TrainingLoop 走完正常落位后识别标记**作废本轮**（it 不前进）。
冒烟保真度 = 与真训练逐字节同路径；作废标记使任何消费方都不会把回显权重当真 PPO
吃进去（自保护）。

落地（`bun run check` / pytest test_remote_ppo 32 绿）：
- `remote/worker.py --echo`：下载/校验/commit/course_fp 全走，跳过 torch 与 PPO，
  result = init 权重回显 + manifest 指纹回显 + `smoke: true`（validate_result 不拒额外键）。
- `trainer/loop_steps._remote_ppo`：`verify_and_land` + `mark_job_completed` 后查
  `result["smoke"]` → 抛 `SmokeVoidRoundError`；落位权重与发布时逐字节相同（init 回显），
  无需回滚。
- `trainer/loop_core.run`：捕获 SmokeVoidRoundError——`--smoke` 干净退出，真训练 `it -= 1`
  原地重试（不计失败连击、不 sleep）。**作废轮不写 iteration 事件** →
  `last_completed_iter` 续跑锚点零污染（实测账本 0 iteration 事件）。
- `biz/cli.py --smoke`；`tools/hub-start.ts --smoke-only` 新增 Kaggle 交互预演阶段
  （真 job 发布 → echo worker 穿隧道 claim→payload→code→result → 落位 → 作废退出）。
- `remote/hub_client.wait_job` 加固：轮询容忍瞬时网络错误与 5xx（快速隧道抖动曾
  一击废掉整轮迭代 → 连击重试堆积陈旧 pending job）——24/7 隧道运营可靠性修复。
- 闪窗收尾：`archive.py`（git push）/`trainer/run_rl.py`（rev-parse）补接
  `common.platform_utils.POPEN_NO_WINDOW`（console-less 父进程拉 git 会新建可见控制台；
  其余文件的接线早已完成）。
- 闪窗第二三轮排查（看门狗实证法：EnumWindows 扫可见 ConsoleWindowClass 窗口记
  PID）：漏网点共两处——`remote/hub_client.git_head`（每次发布）与
  `common.codehash.dirty_hash_files`（每轮派发的 dirty-tree 检查）——均已补接。dirty 检查
  本身保留：它只管**远端** pull 节点的 restart 循环护栏（self 节点经 is_self_node
  豁免、纯重启零 git 操作，2026-08-30 修订），与 code.zip 直接打包无关。
- `tools/hub-start.ts drainStaleJobs`：TrainingLoop 新启动前下架陈旧 pending job
  （删 payload.zip → hub claimable 跳过；账本保留 job_pending 真实历史），避免真
  worker 空烧 GPU 租约。

实测（20:56 冒烟）：发布 8s（断点续跑）→ echo worker 全趟 54s → 落位 → 作废退出；
账本 0 iteration 事件。教训：Bun Windows `detached` = DETACHED_PROCESS（子进程完全
无控制台，hwnd=0 实测），孙进程（git 等）会新建可见控制台闪窗——python 侧子进程
一律挂 POPEN_NO_WINDOW。

---


## §32 决策正文归档（搬自 `DECISIONS.md`，2026-09-23）

> 2026-09-23 把 `DECISIONS.md` 里这些条目的**正文全文**搬到这里（索引行与编号仍留在
> `DECISIONS.md` —— 编号永不重排）。锚点 = `### §<旧编号>`。

### §2026-09-11-nntrain-cloud-halt（2026-09-11，用户指令：停机=停云端省 GPU 限额、本地进程都不停、console 出横幅）

- **背景**：§385 只做了门口径修复，没动"停车不省云配额"：loop 一停只是不再派活，Kaggle/Colab worker 照烧
  （max_idle ≥1h 才退）。用户明确语义：**停机 = 停云端机器省 GPU 配额，本地 hub/console/trainingLoop 一律不停**；
  停机后 console 界面显示红色横幅。
- **备选与否决**：训练进程内自行发停机 —— 否，SIGKILL/OOM 时执行不到、还多一份调用面；只靠 worker 空闲退出 —— 否，
  要等 ≥1h、停机期间照烧；hub 拒发新 job 但不通知 worker —— 否，worker 继续空转轮询烧会话。
- **决定**：① hub 新增管理端点 /admin/workers/halt|resume|status（Bearer 同 worker 鉴权；volatile），置位后
  /jobs/next 下发 {"halt":true}；② worker 收到达令即干净退出（keepalive 停、cell 走完）；③ exit-watchdog 在
  TrainingLoop 死亡（含设计内停车与崩溃）时自动调 hub halt（幂等）+ console-state.json cloudHalt{at,reason}
  持久化；④ console 顶栏红色横幅显示停机原因 +「恢复云端」按钮（手动 cloud-halt/cloud-resume 动作随之提供）。
  云商无 release API 的事实（Kaggle/Colab 需手工断连或到 9h 上限）如实写进横幅文案与注释，不假装全释放。
- **违反后果**：不加则 loop 一停云端照烧（事故复诊/崩溃期间都在空转烧配额）；恢复时漏重启 worker 会话会卡派发——
  横幅与「恢复云端」动作就是主介入路径。
> **（2026-09-11 修订，用户确认＂停机≠省配额＂）**：worker 退出≠云机释放——Kaggle/Colab
> 宿主会话不因此停止计费（Kaggle 无释放 API、Colab 空闲约 90min 才回收）。停机的真实边界：
> ① Colab 部署下 halt 达令触发 `google.colab.runtime.unassign()` 真释放实例；② Kaggle 等无 API——
> 横幅与动作文案改为**诚实警告**（worker 已离线、宿主会话仍在计费、必须人工断开），不再声称＂省 GPU 配额＂。
> 恢复路径不变（hub resume + 重启云端 worker 会话）。

---

### §2026-09-11-remote-worker-hotswap-supervisor（2026-09-11，云端热更新事故修复：os.execve 打掉 notebook kernel，改监督器+子进程）

- **背景**：远程 worker 热更新（CodeChangedError → 重启换代码）原用 `os.execve` 原地替换进程
  镜像。pull 模式 notebook（battle-rl.ipynb）把 `worker_loop` 跑在 **kernel 进程内**——execv 后
  ipykernel 对 sys.stdout 的重定向对象丢失（日志只进 kernel server 控制台、单元格断流），ZMQ
  执行服务不再应答、Jupyter 判定 kernel 死；用户看到「自重启」后单元格无下文 → 按停止 →
  SIGINT → kernel 重启 → 云端会话报废。真实事故序列：ipynb 日志止于「自重启」行，系统日志显示
  worker 仍在跑 job 却被中断 → kernel restarted。
- **备选与否决**：保留 execv、仅让 notebook 拉子进程 —— 否，execv 替换的是 kernel 进程本体，
  任何进程模型下都吃 stdout 重定向与 kernel 服务，属根本错误；notebook 裸跑子进程不转发 —— 否，
  子进程 inherited stdout=fd1=server 控制台，单元格仍看不到（同一根因的另一面）。
- **决定**：① 热替换统一改为「以退出码 HOT_RELOAD_EXIT=86 干净退出，由**监督器**用同一套参数
  重新拉起子进程」——fresh 进程 sys.modules 必然为空，新代码一定生效；② worker.py 新增
  `supervise_worker(restart_argv)`：worker 跑在子进程，stdout/stderr 逐行转发到本进程 stdout
  （notebook 里本进程= kernel，转发保住单元格），退 86 → 同参重拉，KeyboardInterrupt → 先杀子
  再上抛（不留孤儿 worker）；③ `main()` 拆两模式：默认监督器，env `REMOTE_WORKER_CHILD=1`
  的子进程直跑 `worker_loop`；`worker_loop` 传 `restart_argv` = 有监督器（热替换退 86）、
  None = 无监督器（提示人工重启并返回，旧降级行为保持）；④ battle-rl.ipynb `run_pull_worker`
  改调 `supervise_worker(restart_argv)`；CLI `python -m remote_worker` 照常可用（supervisor 包
  一层、rc 原样上浮，M1 冒烟与 `--once` 退出码语义不变）。
- **违反后果**：任何人把热更新改回 execv、或把 worker_loop 直跑进 kernel 并 execv 自重启，都会
  复现「单元格断流 + kernel 判定死亡 + 中断毁会话」；监督器必须由**不 execv 的进程**承担。

---

### §2026-09-12-multi-course-p3b-supersedes-343（多课程：独占加超时租约重启用 §343；worker 侧有界 FIFO）

- **supersedes §343**：PPO job 分发从"竞速广播"改回**独占加超时**——`GET /jobs/next` 领取即设
  租约（owner + expiry + last_heartbeat **同时置**）并下发 `lease_token`；`claimable_job_ids` 排除
  持有未过期租约的 job；`POST /jobs/{id}/result` 有活租约时验 `X-Lease-Token`（无租约照收，兼容
  旧 worker/重发）；首写锁定保留（hub 重启丢租约的兜底）。新常量 `CLAIM_TTL_SEC = 300`；心跳
  60s 续租，且 `heartbeat()` 必须以它为**唯一** TTL 来源（沿用 `LEASE_SEC = 1800` 会让死 worker
  隐身 30min）。hub 记 `last_heartbeat` 并在 `/jobs/status` 暴露 `lease_expires_in`/
  `last_heartbeat_ago`（worker 侧吞错保持现状）。
- **为何敢重启租约**：§343 的竞速广播在多 worker 下让同 job 被重复算、慢者 409 白烧；单 worker
  时代它靠"孤儿零等待重领"避开 it24 白等 30min，但多课程并行需要 worker 之间不撞车。it24 的教训
  由四道闸抵消：TTL 300s + 60s 心跳续租 + 主动 release + 首写锁定兜底；大抖动双算/hub 重启丢租约
  属已知 edge，结果一致。halt 与租约正交（停机不拦分发、不清租约）。
- **备选与否决**：HUB 侧等待（状态应住执行方，竞态）/ worker 多线程并发 PPO（单 GPU 互挤）——
  均否；选 worker 侧**有界 FIFO**（`WORKER_QUEUE_MAX = 8`，满才 409）+ 同 jid 幂等（顺带修超时
  重试重复执行）+ 失败不堵队 + `/ping queued`；HUB 传输语义零改动。pull 侧 `--poll` 可多 hub
  轮询、`work_dir` 按源分区（`work_dir/<hub_id>/<jid>`），共享课程须同 commit（异 commit 走既有
  86 + 监督器重拉）。
- **违反后果**：回退到竞速广播 → 多 worker 重复算 PPO + 慢者白烧；TTL 调大 → it24 倒车（死 worker
  回收失灵）。plan：`plan/multi-course-parallel-training.md` §3.8/§3.9、P3b；实现见
  `nn-training/remote/{protocol,hub_server,worker_server}.py`。

---

### §2026-09-13-bc-cloud-integration（2026-09-13，BC 训练整合进 云-HUB-LAN：云端第二任务类型 kind=bc；用户指令五步）

- **决策**：远程任务协议引入 `kind` 维度（"ppo" 缺省 wire 兼容 | "bc"），BC job 复用
  HUB job 全套（发布/租约/账本/回传/落位）与 LAN 节点协议（/v1/task ?mode=bc），
  云端 worker 按 kind 分叉执行（bc → `worker/train/bc.py::train`），控制台 BC 课程复用
  trainingLoop 组件键（spec 分叉为 trainer/run_bc.py）。设计全量：`plan/bc-cloud-integration.plan.md`。
- **拒绝的替代方案**：为 BC 建独立管线（第二个 hub/job 协议/独立控制台组件）——重复
  鉴权/租约/账本/落位/冒烟五套已验证机制，维护面翻倍；BC 用 Colab notebook 手工跑
  （现况）——无断点续跑、无节点并发、无归档纪律，且与多课程体系脱节。kind-branch 让
  "第三种任务类型"（如 offline eval job）有先例可循。
- **边界**：bc manifest 免必填 reward/γ/λ（无 RL 语义）；mode 红线 ppo↔bc 互斥（串型
  拒收）；BC 无 init-weights（`init_weights_fp` 恒 "bc"）、无 opt tar 往返（不跨轮续训）；
  wins-only 败局 = `kept:false` 空容器（合法结果非失败）；BC 课程独立文件种类
  `.bc.jsonc`（biz/bc_config.py，D14 同规 `bc_corpus_identity_fp`）；smoke = 尺寸压缩
  真一轮 + scratch 落位 + 账本零污染（不覆盖 out、不写 bc_round_completed）。
- **教训入册**（`docs/nn/remote-transport.md` §5）：单 shard 语料 shard 级切分 train=0 崩溃
  （make_loaders 回退样本级）；agent 结果缓存键不含任务参数 → smoke 独立 iterId 命名空间；
  LAN 节点需升级（git pull + restart）才有 `bcSupport` 能力位——升级前 fail-closed 不派。

---

### §2026-09-15-goalnn-local-ppo-worker（2026-09-15，本机 PPO 拆成独立 worker：控制台 `local` 预设 = hub-server + local-worker + trainer；用户指令）

- **背景（用户指令）**：「把本地 PPO 拆分为一个独立 worker，可以随时启停，与云端 worker 一致，
  同样支持 pull/push 模式。」此前 `--ppo local` 是**进程内**执行：`TrainingLoop`（run_rl）在自己的
  进程里 `load_episodes → chunk_episodes → ppo_update`，整轮阻塞——PPO 不能单独停、不能单独换代码、
  不能挪到另一台机器；而云端 worker（`remote_worker`）早就是无状态、可重连、可随时启停的独立进程。
- **决定（三条，用户逐项拍板）**：
  - ① **本机 PPO = 新的受管组件 `localWorker`**，跑的就是**云端同一个入口**
    `python -m remote_worker --poll http://127.0.0.1:<本课 hub> --out tmp/local-worker-<课>
    --device cpu`（+ 配了 `rl.torch_threads` 才透传 `--threads`）。协议、租约、心跳、幂等重拉、
    热替换退出码 86 + 内部监督器重拉**全部继承、零分叉**（用户选「完整继承」）。push 侧不新增实现：
    执行面就是既有 `workerServe` 组件（`remote_worker_serve`）。
  - ② **控制台 `local` 预设改义**：`hubServer → localWorker → trainingLoop(--ppo remote
    --remote-transport pull --remote-hub-url 本机 hub)`，并新增 `--remote-transport` 开关（run_rl 与
    run_bc 同步）把传输**钉死 pull**；控制台**不再提供进程内 PPO 入口**（run_rl `--ppo local` /
    run_bc `--local` 保留给直调 CLI 与 R9 远端失败降级落点，只是不再被预设编排）。
  - ③ **整树停止**：`localWorker` 是「父 supervise_worker + 子 worker_loop」两进程，停止/重启走
    `core/net.ts::killPidTree`（Windows `taskkill /T /F`；POSIX 先验 `pgid === pid` 再组杀，否则退回
    单进程 stop），判定唯一来源 `stack/specs.ts::COMPONENT_KILL_TREE`。
- **为什么必须 `--remote-transport pull`（本次唯一的新语义，也是最贵的一个坑）**：`_remote_ppo` 的
  历史优先级是「rl-config 里本课 `gpu_push` 节点 > hub」——某课用 push 跑过一次后
  `courses.<课>.push_node_url` 就留在配置里，此时 `local` 预设会把 job **静默推去云机**，本机 worker
  永远领不到活，而账本/日志看起来「训练正常」。`auto`（默认）保持历史行为零变化，`pull`/`push`
  是显式裁决，非法组合响亮 `SystemExit`（不静默回落）。
- **拒绝的替代方案**：① **不新增组件，只给 `workerServe` 加 pull 能力**（用户裁定的备选）——
  同一个进程既被推送又轮询会让「push 服务端」与「pull 轮询者」的生命周期/健康语义混在一起，
  而两者的失败形态与日志完全不同（无法一眼定位）；② **新增 `local-pull`/`local-push` 预设、
  `local` 保持进程内**（用户否）——两套本机 PPO 语义长期并存，等于把「已拆干净」这件事半途而废；
  ③ **控制台把 `courses.<课>.push_node_url` 清空来实现 pull**——该键是 push preset 的用户配置，
  静默改写别人的配置是比多传一个旗标严重得多的事故面；④ **让本机 worker 也走 `--local` 的进程内
  回退**——那就没有「随时启停」，正是本次要消灭的东西。
- **刻意不做的事**：不动 `rl.remote_hubs[<课>]`（它是 pull preset 隧道 URL 的家，`stepCloudflared`
  复用已建隧道时**不会重写**它，写本机 hub 进去会把 pull preset 悄悄改成打本机 hub）——本机 hub
  只经显式 `--remote-hub-url` 注入；不动 pull/push preset 的传输语义（`auto`，行为零变化）；
  不动 `trainer/loop_steps._serial_ppo`（R9 降级与直调 CLI 仍走进程内路径）。
- **副产物（顺手修的一处既有红）**：`dashboard/tests/training-selfnode-cwd.test.ts` 在 HEAD 上就是
  红的——`selfNodeSpec` 缺 `cwd: REPO_ROOT`，控制台以 `dashboard/` 为 cwd 启动时
  `bun run tools/agent/sampler-agent.ts` 会 Module not found（2026-09-14 回归的护栏先落了红测试）。
  本次补上该字段（一行，spec 与测试同时在线）。
- **违反后果**：local 预设若不钉 pull ⇒「训练在跑但 PPO 其实在云机」的静默错位（最贵的一类）；
  停在 localWorker 上若不整树杀 ⇒ 孤儿 worker 继续轮询 hub 抢 job、抢租约，「随时启停」名存实亡；
  把本机 hub 写进 `rl.remote_hubs` ⇒ pull preset 的隧道 URL 被偷偷改写，云机再也领不到 job。
- **追加（2026-09-15，用户指令：「让 push 模式也能一键用本机 worker_server 作执行面（config
  无 gpu_push 时自动回落到本机 workerServe）」）—— push 的第三种执行面来源**：
  `configurePushEndpoint` 改为三档裁决，返回 `PushTarget {url, source: manual|config|local,
  viaLocalWorker}`：① 用户填 endpoint（ping 门 + upsert **云**节点）；② 留空且 config 有 ping 通的
  gpu_push → 只写课程 `push_node_url`；③ 都没有 → **回落本机 worker_server**：写 `nodes[]` 的
  `local_push` 节点（`gpu_push: true` + `local_push: true`，authKey = `rl.remote_token`，与本机
  `worker_server --token` 同源）+ 课程 `push_node_url` 指向 `http://127.0.0.1:<push 端口>`。
  预设顺序在 `viaLocalWorker` 时多一步 `workerServe`（本机 worker_server 是受管组件）。
  - **为什么必须落 config 而不只注入 `REMOTE_PUSH_NODE` env**：python `_gpu_push_nodes` 的
    gpu_push 分支要求 `push_node_url` 能**匹配到一个节点**——只给 env 而课程键仍指旧/空，
    会走到「匹配 0 个 → WARN → 回落 pull」，而 push 模式没有 hub（`wait_job` 空 URL）直接卡死。
  - **与云节点共存（拒绝的替代）**：直接复用 `applyPushNodeConfig` 覆盖唯一的 `gpu_push` 条目
    更简单，但会把用户填的云 URL 静默吃掉（本仓反复出现过“静默改写别人配置”类事故）。故云/本机
    各一份条目：`applyPushNodeConfig` 的 findIndex 加 `!n.local_push`，回落也从不碰云条目；
    `enabledGpuPushNodes`（复用门/健康探测）**含**本机节点——它同样是真执行面。
  - **`workerServe` 启动改幂等**：回落/复用路径下它可能已经活着，旧实现对每次「启动」都
    kill+重起，会把正在跑 PPO job 的 server 当场打死（还会撞端口）；改为「账本存活或 `/ping`
    通 → 已在运行，不动它」——与 hubServer/trainingLoop/localWorker 同规。
  - **验证**：dashboard `tsc` 干净 + **358 pass / 0 fail**（含 push-config 新增 7 用例：返回
    `source=local` 且写盘 URL 能被 python 过滤命中、两种执行面共存互不覆盖、`allowLocal:false`
    仍响亮报错、预设把 `workerServe` 排进顺序、workerServe 启动幂等的源码级接线门禁）。
- **追加（2026-09-15，用户指令：「把『本机 push 执行面』的当前指向显示出来——卡片上标出本课 job
  现在推给本机还是云机」）—— 执行面可见化**：新增 `pushTargetFromConfig(cfg, course)`（纯函数；唯一指针 =
  `courses.<课>.push_node_url` → 认领 `nodes[]` 条目 → `local | cloud | unresolved`）；慢快照做一次
  `{url}/ping` 直探（`PushTargetProbe{kind,url,nodeId,healthy}`，1500ms，后台刷新同一拍，不进请求路径）；
  `buildStateView` 再补 `active`（trainer 正以 push 模式在跑）。UI = trainingLoop 卡模式徽章旁的
  `tc-cc__push` 徽章（绿=本机 worker_server / 蓝=云 GPU / 红=未匹配；`--idle` = 当前未以 push 在跑，
  只是「配置指向」）。
  - **为什么直探 `/ping` 而不复用节点 pill 的 `/v1/ping`**：判据必须与 python `_gpu_push_nodes` 同一条
    URL——复用会造成两个真相（节点在线 ≠ 能被 push 到）。
  - **`unresolved` 必须显式上屏**：`push_node_url` 指向 config 里不存在的节点时，python 侧「匹配 0 个 →
    WARN → 回落 pull」，而 push 模式无 hub（`wait_job` 卡死）——旧界面看起来完全正常，这正是本次可见化
    的动机。
- **验证（2026-09-15，执行面可见化）**：dashboard `tsc` 干净 + **366 pass / 0 fail**（新增
  `pushTargetFromConfig` 5 用例 + `buildStateView.pushTarget` 快照 1 用例 + SSR 徽章 2 用例）；
  `bun dashboard/src/server/build.ts` 三份 bundle 通过（app gzip 51016B）。
- **验证（2026-09-15）**：dashboard `tsc` 干净 + **358 pass / 0 fail**（59 文件，含追加上面的
  push 回落 7 用例后计数；本条目首落时 351；含新增
  `tests/local-worker.test.ts` 11 用例：spec 形态/poll 目标/killTree/双课隔离/`--remote-transport pull`
  注射/重建逐字段一致/接线 grep 门禁）；根 `bun run check` **1819 pass / 4 skip / 0 fail**；
  nn-training python gate（ruff + mypy + pytest xdist -n 4）绿，含新增
  `tests/trainer/test_remote_transport.py`（run_rl 与 run_bc 两侧裁决 + argparse 接线）；
  `bun dashboard/src/server/build.ts` 三份 bundle 与根 `bun run build` 均通过。

---

### §2026-09-17-kaggle-cred-before-proxy（2026-09-17，Kaggle 引导期凭据必须在装 tailnet 代理之前读；诊断日志落文件）

- **背景**：`battle.tailscale.ipynb` 在 Kaggle 上「完整引导后」会话无声终结（Colab 一切正常；改了几轮
  tailscale/daemon/up-flags 都无效）。人工复制出来的日志止于 `Tailscale IP = …(mode=userspace)`。
- **根因（代码级，2026-09-17 定位）**：`notebook_boot.run()` 把 `HUB_TOKEN`/`PUSH_TOKEN` 的读取放在
  `tailscale_boot.ensure()` **之后**，而 ensure 会把 `HTTP_PROXY/ALL_PROXY` 指到 userspace tailscaled 的
  本地代理——**该代理只转发 Tailscale IP**。Kaggle 的凭据链必然落到 `kaggle_secrets`（对
  `www.kaggle.com` 的 HTTPS 调用），于是引导后读不到 token；`_secret()` 的 `except Exception` 又把它
  吞成空串 ⇒ `/code` 401 ⇒ `SystemExit` ⇒ 会话终结。Colab 的链在 `google.colab.userdata`（localhost
  通道，被 NO_PROXY 覆盖）就命中，`_kaggle()` 永不执行 ⇒ **平台差异**。同 cell 的**内联回退**本来就是
  「先读凭据、再 `_inline_ensure` 注入代理」，顺序是在迁移到远端模块时丢掉的（回归第 5 条）。
- **备选与否决**：让 tailnet 代理也能走公网——否，tailscaled userspace 出站代理设计上只转发 tailnet；
  只往 NO_PROXY 塞 `.kaggle.com`——否（清单不可穷举：Secrets/元数据/git/pip，且**顺序错误本身仍在**），
  但「NO_PROXY 合并平台条目」作为第二道保险保留；给 `_secret` 加重试/回退——否，代理方向本身就是错的。
- **决定**：① `notebook_boot.run()` 在 `ensure()` **之前**一次性读完三个凭据并下传（`_pull` 不再持有
  secret 句柄，签名级防回归）；② `tailscale_boot` 新增 `set_proxy_env()` / `platform_net_env()`：
  NO_PROXY **合并**（不再覆盖平台条目）、记录引导前原值、公网调用前临时还原为平台代理；cell 的
  `_secret` 用同一套（内联 `_platform_net_env()`）；③ 缺 token 时**响亮点名**，不再落到
  「`/code` 401 — HUB_TOKEN 不一致」这种误导措辞；④ cell 日志同时落文件
  （`/kaggle/working/battle-boot.log` → `/content` → `/tmp`），`SystemExit` 收尾/未捕获异常也落文件
  （此前第一手线索全靠人工复制 `[battle]` 行，**SystemExit 正文恰恰不带该前缀**，最容易被漏掉）；
  ⑤ `CFG["ts_engine"]` 阀门（引擎顺序实验，默认 `kernel,userspace` 不变；用于验证
  「kernel 模式那次 TUN/路由尝试动过容器网络」这条待验证假设）。
- **违反后果**：任何人再把「读平台 Secrets / pip / git」放到引导之后，Kaggle 上都会复现「无声终结」；
  任何只打 stdout 的引导都会在下一次无声死亡里丢掉全部证据（本轮排障成本的一大半在这里）。
- **配套事实（同批）**：`code.zip` 是**会话启动时**的快照（现实现：`remote/code_snapshot.py`，
  hub `/code` 直接回文件）——改了 `remote/` **必须重启 loop/hub**，否则云机跑的是旧运行时；日志里的
  `sha12` 就是用来跟 loop 侧对账的（§2026-09-16-kaggle-kernel-no-torch 的子进程探测修复正是靠它才生效）。
  ⚠ 本节原文写的是「**TrainingLoop 启动时**的快照（`trainer/loop_steps.py::pack_code_zip`）」——那是
  2026-10-10 之前的旧口径（§79 已把打包时机上移到会话启动，`pack_code_zip` 也早已搬到 `remote/hub_client.py`）。
  按「记账只增不改」保留原文，以 §79 为准。
- **回归测试**：`nn-training/tests/remote/test_bootstrap_proxy.py`（7 例：NO_PROXY 合并 / 平台代理还原 /
  异常路径还原 / 引擎顺序 / ★凭据前置 / `_pull` 签名 / 缺 token 点名）；`tmp/repro-old-order.py`
  对 HEAD 的**修复前**代码复现了「引导后读 HUB_TOKEN」，断言当场抓住（§7.1）。
- **未决（下一步验证）**：E1 用落盘日志跑一次 Kaggle 定位真实死点；E2 「boot 完静置 5 分钟不 import
  torch」对照（排除 daemon/平台网络被杀）；E3 `ts_engine=userspace`（排除 kernel 尝试的副作用）；
  E4 对开卡 `sha12` 与 loop 日志核对 code.zip 新鲜度。
- **同日扩展（2026-09-17）：本机 hub 地址也走同一批凭据（键名 `HUB_IP`）**。
  - **背景**：`CFG["hub_url"]` 是「每个会话都要手填、值却长期不变」的值（hub 跑在操作者本机，
    Tailscale IP 在设备重注册前稳定）——**正是 secret 的用途**；留在 CFG 里等于每开一次
    Colab/Kaggle 就要人肉改一次，而它的模板值 `http://<本地TS_IP>:8787` 忘了改就会拿一个
    带尖括号的主机名去连（错在 DNS 层，比当场点名难查得多）。
  - **决定**：① `HUB_IP` 走与 `TS_AUTHKEY`/`HUB_TOKEN` 同一条取用链（环境变量 → Colab/Kaggle
    Secrets → CFG 手填），读进 `CFG["hub_ip"]`；有值时**压过** CFG `hub_url`。② 取值两吃：
    裸 IP/主机名自动配 `CFG["hub_port"]`（缺省 8787），整条 URL（自定义端口/域名/协议）原样用 ——
    同一个键不必记两套约定。③ CFG 模板值含 `<` 一律视为**未填**（返空串，由调用方响亮失败并
    点名该填哪个键）。④ 解析逻辑单源住在 `remote/tailscale_boot.py::resolve_hub_url`：两个
    notebook 都从 GitHub raw 拉这个模块**同一个文件**，而体检那边只拉这一个（消费点
    `notebook_boot.run()` 与 `diagnose()`）；⑤ `HUB_IP` 与其它凭据同批**在引导之前**读（同上条根因：
    引导后平台 Secrets 就够不着了）。
  - **备选与否决**：写进 CFG 让人肉填 —— 否（每会话一次的人肉步骤，且忘改就是带 `<` 的主机名）；
    只在训练 cell 支持、体检 cell 不改 —— 否（会出现「体检说连不上、真跑却连得上」这种最难信的
    诊断结论）；新增 `HUB_URL` 键名 —— 否（`HUB_TOKEN`/`HUB_IP` 同族命名更可猜，且 URL 形态仍
    由 `HUB_IP` 一个键容纳）。
  - **违反后果**：把 `HUB_IP` 的读取挪到 `ensure()`/`_inline_ensure()` 之后，Kaggle 上会复现
    「凭据读成空串 → /code 401 → 会话终结」；把内联回退的解析改得与 `resolve_hub_url` 不同源，
    则两条路会连到不同的 hub（GitHub raw 不可达时才暴露，最难复现的一种）。
  - **回归测试**：`nn-training/tests/remote/test_notebook_hub_ip.py`（14 例：内联回退的解析与
    `resolve_hub_url` **逐例对账**（8 例取值 + 2 例未填 → `SystemExit` 且点名两个键）、缺省端口
    跟随模块常量、两个 cell 的 HUB_IP 读取位置早于代理引导、体检 cell 把 `hub_ip`/`hub_port`
    喂进 `diagnose`）；notebook 侧接线改动用**先红后绿**验过（把缺省端口字面量改成 9999，
    对账断言当场红）。

---

### §2026-09-17-goalnn-remotewire-m0m2（2026-09-17，远程 PPO 传输计量 + 协议瘦身落地；退路与安全阀是硬要求）

- **背景**：`plan/remote-wire-remediation.plan.md` M0–M2 实施（分析见 `plan/kaggle-rollout-feasibility.md`：
  push 上行 4.43MB/轮里 ≥3.2MB 是恒定或可再生的字节）。切片提交：M0 `0bc7a69`、M1 `fa6a34f`、M2 `a59b1ef`。
- **备选与否决**：① 只在 `_remote_ppo` 里记字节 —— 否（生产路径与验收 harness 会各记一套，数字对不上账）；
  改记在传输客户端层的返回值，两边共用同一份账。② M2 让节点「自己留着状态、hub 不管」 —— 否（违反 D12：
  缓存只决定「这坨字节要不要再传」，sha 对账必须仍能在 hub 侧重算）。③ B5 只在旧节点上试一次 JSON —— 否。
- **决定**：① `wire` 子字典（iteration 事件 + worker result 回传）是**唯一**传输口径，键为 additive，
  旧行无键 = None，`validate_result` 不校验未知字段；`/admin/net-probe?bytes=N` 走鉴权、确定性填充。
  ② 瘦身走**运行期开关**（`slim`，缺省关＝逐字节旧行为），开关取值必须进指标，否则事后无法按选项分组。
  ③ opt/ref 一律对 **raw（编码前）字节**取 sha256 做内容寻址；节点侧重写在 `blob_cache/<sha>` 的那个
  opt 就是它自己刚产出的那份 ⇒ 同会话命中率 100%。④ **安全阀**：`opt_sha` 存在但 blob 取不到 ⇒
  响亮失败（`RetryableError`/`ProtocolError`），**绝不**静默退回 `load_state_into` 开新 Adam ——
  那是把 D5 的动量延续悄悄改成「每轮零动量」，而日志上一切正常。⑤ B5 的 `/job` 体走二进制（BRJ2），
  但 4xx 时**保留一次 JSON 退路重发**：协议不匹配绝不能让一整轮 job 丢在最后一米（同 result v2 规矩）。
- **三问门（通过）**：① 被否决备选见上；② 未来再犯 ——「数字分别记两处」「取不到就静默 warm-start」
  「把退路优化掉」每条都会再出现；③ 无法就近表达 —— 横跨传输客户端 / 两个解析端 / 校验语义 / 回退开关。
- **违反后果**：再出现静默降级 warm-start ⇒ D5 语义被无声改写（本仓最怕那类 bug）；删掉退路重发 ⇒
  新旧混合部署时整轮 job 丢失；开瘦身却不在指标里记开关 ⇒ 无法归因。
- **配套事实（M1 实测，2026-09-17 本机）**：`http2` 上行 p50 4.7–4.9s / `quic` 23–33s（2MiB，每臂 2 轮
  独立 run，run3 八连发无退化）⇒ **决策门 1 命中，默认 `http2`/`edge-ip-version 4` 有实测支撑**；
  数字与探针用法见 `docs/nn/remote-transport.md` §7（合并时曾为避免撞号改号，2026-09-23 重组后统一重排）。同在那一轮量到的一个坑：本机 `HTTPS_PROXY=127.0.0.1:7890`
  而 `NO_PROXY` 不含 `*.trycloudflare.com` ⇒ **任何打隧道 URL 的本机客户端必须绕过代理**
  （不绕会拿回 `SSL: UNEXPECTED_EOF_WHILE_READING`，而 cloudflared 日志看起来完全健康）。
- **B6（xz preset 3→6）已量、不采用**（2026-09-17，3 份真 payload）：体积只 −2.6…−3.0%（~34KB），
  打包却 +188…+199%（关键路径 +6.3s/轮），按隧道实测 3.5 Mbps 那 34KB 只值 0.08s ⇒ 净亏。
  结论就写在 `common/protocol.py` 常量旁（就近表达，防将来重测）。
- **补记（2026-09-17，同批）**：① M2 的 `slim` 补上「启动时提供选项」整条链（原来只能手改
  rl-config.json ⇒ A/B 无路）：类型/双域 `SlimMode`、`resolveSlim`/`slimToCfg`、console-state、
  preset 白名单与落库、启动弹窗控件与当前生效值。**双域是铁的**：UI/console-state/body 用
  `'on'|'off'`，rl-config 必须 `1|0`（python `--remote-slim` 是 `type=int,choices=(0,1)`，
  写字符串会让训练启动直接报错），换算只允许走 `slimToCfg()`。② 修掉一个真缺口：
  `wire.protocol`/`wire.edge_ip` 原**恒为 null**（CLI 从未声明这两个参数，而 `_wire_from_result`
  读的正是 args）⇒ §1.4「开关取值必须写进 iteration 事件」过去并未满足。现由 CLI 参数 +
  `_course_cf_tunnel`（CLI > `courses.<stem>.cf_*` > `rl.cf_*` > None）填上。
- **未做（不写成已做）**：M2 的云机绝对值确认**未跑**；M3（rollout 上云）按 §5.1 门 1 已命中、
  门 2 待测，且 M2 后上行仅 ~1.2MB ⇒ 当时留档不做（**后经人工指令开工，见下条**）。

---

### §2026-09-17-goalnn-rollout-on-cloud（2026-09-17，M3 rollout 上云：**人工指令覆盖计划的决策门**，

安全阀与「不许静默降级」是硬要求）

- **背景与授权**：`plan/remote-wire-remediation.plan.md` §5/§6 的原文是「门 1 命中 ⇒ M3 直接留档不做」，
  门 1 在 M1 实测中已命中（`http2` 把 2MiB 上行压到 p50 4.8s）。本次开工依据是**用户指令**：目标腿是
  TPU 实例（v3-8 = 96 vCPU），rollout 上云在那里收益极高。**门的结论没变，是决策权变了** —— 记录本条
  是为了让后续 agent 不会把「代码里有 M3」误读成「门开了」，也不会拿旧的『留档不做』去回退它。
- **备选与否决**：① 让节点自己拼 rollout 命令（否决 —— hub 的 `build_rollout_cmd` 是三导出器 + 课程覆盖
  + D14 血缘的唯一拼装点，节点重算 = 在协议里复制一份它的知识，早晚漂）；改为 hub 发 argv、节点只执行。
  ② 上云轮降级本机（否决 —— 本地没有 shard 可训，「降级」只能是静默丢掉一整轮）；③ 用 `local_slots=0`
  + 手工摘节点来关本地采样（否决 —— 靠配置正确；改为 loop_core 在 node 轮**结构上**跳过整个采样相位）。
- **决定**：① 新 job `kind="iter"`（走 BC 开过的 kind 通道），manifest 追加必填 `ts_code_sha256` + `rollout`；
  rollout 规格 = 逐局 argv（白名单只放行 `tools/sim/export-rl-rollout.ts`，`--out`/`--weights` 必须 job 内
  相对路径）。② TS 运行时按内容寻址（`pack_ts_code_zip` 固定时间戳 ⇒ 同内容同 sha ⇒ 节点缓存可命中）；
  白名单打**整棵 `tools/**` + `src/**`** 而不是手挑子目录（实测依赖闭包会跨出 `tools/sim` 到
  `../eval/godai-score`；手挑 = 在猜依赖图）。③ 声明集用 `iter_expected_data_fp`，节点侧对实产集
  用**同一个函数**复算并拒收不符 —— 这不是等价替代，是「上云轮没有本地副本可重算」的唯一替代。
- **开关与回退**：`--rollout-src auto|local|node`（缺省 auto → local，逐字节旧行为）；值住 rl-config
  （`rl.rollout_src` / `courses.<课>.rollout_src`，D14 血缘：选项永不进 curricula），并随每轮写入
  iteration 事件的 `wire.rollout_src`（否则事后无法按「实测在哪跑」分组）。控制台启动弹窗提供选项。
- **安全阀（配错一律响亮，禁止静默降级）**：node 与 `--target-transitions` 互斥（补波要读本地 shard）；
  发布时 traj 已有本地 shard ⇒ 拒发（双份采集）；实产 shard 集 ≠ 声明集 ⇒ 拒收；`_ensure_ts_code` 的
  sha 不符 ⇒ `RetryableError`。上云轮**不经过** `_remote_ppo_or_degrade`，所以 4xx（鉴权/闭锁）
  立即停腿的判据必须在 `_remote_iter` 里**另补一份**——否则 x3-step 事故的「403 白烧 5×30s 重发同一 job」
  会重演。
- **控制面同步（计划 §5.4 「最容易漏一半」）**：本地采样/预采结构上关闭；`rollout_sec` 用节点自报
  `elapsedSec`（用 t_rollout 会把 PPO + 传输算进采集 = 假指标）；`metrics_stats` 与 `_check_quota_incident`
  在两轮均**跳过**（上云轮本地零 shard 是预期，不跳就是假精度统计 + 每轮假配额告警）；eval 链零改动。
- **三问门（通过）**：① 被否决备选见上；② 未来再犯 ——「节点自己重算调度规格」「上云轮降级本机」
  「内容寻址缓存忘了加进 prune 豁免名单」每条都会再出现（第三条 M2 已经犯过一次）；③ 无法就近表达 ——
  横跨协议 / 两个执行端 / 控制面读取点 / 回退开关 / 控制台 UI。
- **配套事实**：逐位对拍已验（`tests/worker/test_remote_iter_real_bun.py`，真 bun + 真权重，同 argv 跑两遍逐文件 diff，
  含 `_rl_report.json` 除 `elapsedSec` 全字段）；协议/规格/执行器/失败语义/传输端点共 ~70 例。
  **未做（不写成已做）**：真远程轮次的绝对值（`wire.up_sec`、每轮墙钟）与 TPU 腿上的 target ~10s ——
  本机无节点可跑；M2 的云机绝对值确认同样仍欠。细节见 `docs/nn/remote-transport.md` §8（合并时曾改号，2026-09-23 重组后统一重排）。
- **收益前提不变**：≥16 vCPU 的腿才成立（GPU T4×2 = 4 vCPU 直接否，见 `plan/kaggle-rollout-feasibility.md` §3.3）。

---

### §2026-09-17-hub-restart-deadlock-hardening（2026-09-17，hub-server 重启死锁：D9 改序 + 回环永不封禁 + 原子实例锁 + 停止 trainer 即释放锁）

- **背景**：hub-server「崩溃后手动重启失败」，控制台只报「意外退出」，日志为 `端口 127.0.0.1:8787
  已被占用——拒绝启动（禁止双监听）`。根因链与现场日志、备选否决的完整版见 `docs/nn/remote-transport.md` §6。
- **根因（三层同族）**：① 旧 `_auth_ok` **先查封禁再验 token** ⇒ 本机组件用陈旧 token 连打 5 次就被
  封一小时，且**连正确 token 的健康检查/训练循环/worker 拉活一起 403**；② cloudflared 回源把隧道
  流量也归成 127.0.0.1，回环被封 = 整机服务面连坐；③ 封禁只住**进程内存**、只能重启清除，而旧实例
  还活着占着端口 ⇒ **重启被自己占的端口挡死** = 只能人工杀进程。另两处同族障碍：双监听守卫的
  「探测→bind」TOCTOU（Windows 还能双绑成僵尸）、账本 pid ≠ 锁持有者时「停止→启动」被 trainer 锁卡死。
- **决定（四点）**：① **D9 改序**（`hub/server.py::HubHandler._auth_ok`）——先验 token，
  **合法 token 永远放行**，封禁只拒无效鉴权尝试（封禁期的无效尝试 403、不计数、不延长）；
  ② **回环永不封禁**（`_is_loopback`）——`127.0.0.0/8` / `::1` / `::ffff:127.0.0.1` 的失败**不计数、
  不封禁**（鉴权边界与 401 审计行不变；用户口径「本地 127.0.0.1 鉴权失败不要锁地址」）；
  ③ **服务侧原子实例锁**（新 `common/instance_lock.py`，路径 `nn-training/.<kind>.<port>.lock`，
  按端口键控）——拿锁 → 端口探测 → bind 三道闸，陈旧锁按「持有者已死 / 命令行缺该服务指纹」
  接管（指纹可给多个：同一服务常有多个合法入口），身份读不到即 fail-closed，锁文件**写不下**
  （只读 FS）时 fail-open 且响亮告警（守卫是纵深防御的第二道闸）。接线：`hub_server`（8787 类）
  与 `worker_server`（push 端口，经 `remote_worker_serve`）——后者的僵尸更贵（HUB 会把 job POST 进
  无人应答的监听端口，表现为推送静默卡死）；④ **「停止 trainer」即释放**（`launch/cli.ts::releaseTrainerLock(s)` +
  `server/actions/stop.ts`）——释放本课 run_rl/run_bc 锁，**先核验进程身份**才停存活持有者，身份不符只告警；
  ⑤ **隧道来源还原（B，同日追加）**——②把回环整段豁免后，隧道入口（cloudflared 回源也归成 127.0.0.1）
  变成「只 401、不计数、不封禁」，等于对公网暴露面零封禁。新增 `hub_server.attributed_source(peer, cf)`：
  **只在「TCP 对端是回环」时**采信边缘注入的 `CF-Connecting-IP`（须为合法 IP 字面量且非回环值）
  ⇒ 按**归因 IP** 计数/封禁；无头 / 头不是合法 IP / 头写的还是回环值 / 对端不是回环 ⇒ 一律归因 TCP 对端。
  直连（tailnet）对端**只认 TCP 对端 IP**——那台机器能自己写任何头，采信它等于把封禁能力交给攻击者。
  审计行随之带上 `peer=` / `src=` / `via=cf|peer`（否则事后分不清封的是隧道来源还是直连来源）；
  **访问日志（`log_message`）同样补 `src=… via=cf`** —— 回源流量原本全写成 `[hub-server 127.0.0.1]`，
  这正是本次事故排查的最大阻雾（`log_message` 只打非常规事件，不刷屏；`self.headers is None` 的早期
  错误路径有护栏）。
  可采信的头**只认 `CF-Connecting-IP`**，不认 `X-Forwarded-For`（后者是可追加的逗号列表，取哪段都是语义游戏）。
- **被否决备选**：调大阈值/时长（本质是封禁**作用面**，不是次数）；回环也计数（回源流量冒充回环来源，
  惩罚无据）；加解封管理端点（真解药本就无需人工介入）；只靠端口守卫（TOCTOU + Windows 双绑）；
  按「锁里 PID 活着」直接杀（PID 复用误杀无辜）；**全局无效尝试退避闸（429/延迟，方案 C+D）**——
  它的全部收益建立在「封禁不可用」之上，而 B 一旦生效就重复了；B 失效时它也只能压速率、不加安全，
  却要给每条合法路径都加一条延迟分支（合法 token 先过、不受影响，但多一个恒常状态机）。收益重叠、
  成本不为零 ⇒ 不做。**删掉封禁机制（方案 E）**同理被否：tailnet 直连那一侧的来源标识是可信的，
  在那里封禁仍然有效，不该为隧道侧的难题陪葬。
- **头部可伪造时的失效代价（预登记，供事后对照）**：本方案唯一未实测的假设是「Cloudflare 边缘**会覆写**
  `CF-Connecting-IP`」（仓里无 CF 头读取先例、无 ingress 配置、此沙箱无网络，无法离线验证）。假设不成立时
  最坏后果**两条都良性**：① 攻击者轮换头值 ⇒ 拿不到封禁，效果退化为「回环豁免」（= 本方案之前的状态，
  不会更差）；② 伪造某个 tailnet worker 的 IP ⇒ 那个 IP **只**会被拒「无效鉴权尝试」，带正确 token 的
  请求照常放行（改序使然）⇒ 不构成对合法对端的 DoS。**实测法**（2 分钟，用户可随时做）：向隧道发一次
  带伪造头的无效鉴权（`curl -H 'Authorization: Bearer wrong' -H 'CF-Connecting-IP: 203.0.113.7'`），
  看 `hub-server.out` 的 `AUTH FAIL` 行 `src=` 显示伪造值（⇒ 可伪造，本方案降级为 B0）还是真实公网
  出口 IP（⇒ 假设成立）。若显示伪造值，回退动作 = 把 `attributed_source` 的 `cf` 分支删掉（一行），
  语义即回到「回环豁免」，不需要改测试以外的任何东西（`test_attributed_source_matrix` 是唯一直接
  断言该分支的用例）。
- **违反后果**：把封禁检查挪回 token 校验之前 = 整机自锁；让回环重新计数/封禁 = 隧道流量与本机组件
  互相连坐；停止 trainer 只杀账本 pid = 「停止→启动」死锁回归。
- **回归测试（第二批）**：`nn-training/tests/common/test_pid_probe_windows_safe.py`（6 → **8**，覆盖六处入口，
  含 AST 唯一实现门禁与 tmp-clean 副本契约）；`dashboard/tests/training-port-reclaim.test.ts`
  （6 → **15**：stepCloudflared 接线门禁、`ownsResource` 声明/监督器接线门禁、
  `portOwnedBy` 注入/真实监听/空清单两义三组）。
  A/B 取证（`tmp/probe-red.log`、`tmp/cf2_probe.py` 输出）：detached worktree 对 HEAD 跑新测试
  6 红（含 `tmp-clean._pid_alive(0) = True`、`_pid_alive(-1) = True` 的行为级红）；cloudflared 侧
  HEAD 上 `stepCloudflared` 既无 `reclaimPort` 也无端口归属校验、就绪判定是裸 `tunnelEdgeReady`；
  监督器侧 HEAD 上 `ownsResource` 在 `ProcSpec`/`specs.ts`/`server.ts` 三处**全都为 0 次**。
- **回归测试（第一批）**：`nn-training/tests/hub/test_hub_auth_d9_order.py`（11 → **19**，2026-09-17 追加 8 例：
  归因矩阵 / 隧道来源 5 次即封且第 6 次 403 / 被封归因 IP 持合法 token 仍放行 / 本机无头组件仍豁免 /
  直连对端自带头不算数 / 伪造头无害 / 访问日志带 `src=`（含直连与无头两负例）/
  `headers is None` 的早期错误路径不抛）、`nn-training/tests/common/test_instance_lock.py`（9，含真进程同时三启
  恰好存活一个）、`dashboard/tests/trainer-lock-release.test.ts`（13）；A/B 取证 = detached worktree 跑
  新测试对 HEAD 红（`assert 403 == 200`；归因来源一节另附行为取证
  `tmp/cf-red-behavior.log`：修复前 5 次「回环+CF 头」无效鉴权后 `is_blocked(203.0.113.7) = False`、
  `_auth_fail = {}` ⇒ 隧道入口确实零计数）。
- **配套（同日同族）**：控制台启动前按端口回收幸存占用者（`stack/hub.ts::reclaimPort`，已接在
  `stepHubServer` / `stepSelfNode`）。**`workerServe` 控制台路径故意不接**：worker_server 可能在跑
  数小时的 PPO job，`/ping` 失败（如 token 临时不匹配）就回收它 = 直接炮掉在途 job；而该路径
  现在会先复用 `/ping` 通的幸存者，不通时拿不到锁也会**响亮拒绝并指向日志**（含持有者 PID 与
  锁路径），足以人工处置 —— 要不要让控制台代劳杀进程，留待用户拍板。
- **铁律（新增，实现唯一化）**：**存活探测在 Windows 侧禁止用 `os.kill(pid, 0)`**——它是
  `TerminateProcess(handle, 0)`，会把被探测的进程**直接杀掉**；且 `except Exception → 不活` 会把
  「我杀了它」记成「它本来就是死的」，护栏静默失效；`pid <= 0` 一律判不活（POSIX 上
  `os.kill(0/-1, 0)` 命中**进程组**，会把残缺锁当成活人持有 ⇒ 同名课永久拒启 / tmp-clean 永不收敛）。
  **唯一实现 = `nn-training/common/pid_probe.py::pid_alive`**（stdlib-only 顶层模块，与 `common.platform_utils`
  同层；`remote/` 与 `train/` 都直接 import 它而**不经过对方的 `__init__`**——`remote/` 要独立
  打进 code.zip、`worker/train/loop_util` 刻意保持 torch-free，两个方向都不能反向依赖）。
  四份具名薄壳全部**委托**它：`worker/train/loop_util._pid_alive`、`run_rl._runrl_pid_alive`、
  `common/instance_lock._pid_alive`、`remote/notebook_runtime._pid_alive`（后者原是**函数内的
  嵌套闭包**、不可被测试导入，已提到模块层）。**唯一的保留副本** = 仓根 `tools/tmp-clean.py`
  （根级开发工具不能依赖 nn-training 的包/路径布局），按契约自带 Windows 分支 + `pid<=0`，
  一致性由源码门禁守住。
  **为什么必须唯一**（18 小时内同类隐患在 3 个不同文件各自踩了一次：`loop_util` 裸 `os.kill`、
  `notebook_runtime` 嵌套闭包+裸 `os.kill`、`tmp-clean` 缺 `pid<=0`）：「每加一个调用点就多一份
  可漂移的实现」就是这类 bug 的根因面；收敛成一份后，“Windows 安全”只需在一个地方成立。
  回归 + 行程门禁：`nn-training/tests/common/test_pid_probe_windows_safe.py`（六处入口全纳入同一组断言：
  注入假 kernel32 断言 Windows 分支**零 os.kill**；AST 门禁断言 `nn-training/` 里真调用
  `os.kill(pid, 0)` 的文件**只有 `common/pid_probe.py` 一个**——已排除注释/docstring 与
  `os.kill(pid, 15)` 这类**故意发的信号**；并断言四份薄壳不得再自带 `import ctypes`）。
- **隧道 metrics 端口的双绑窗口**（同日追加）：cloudflared 是**第三方二进制**，没法在它内部
  装实例锁（hub/worker 那层是 python 自己拿 `O_CREAT|O_EXCL`）⇒ 控制台侧回收就是它**唯一**
  的一道闸。`stepCloudflared` 在 spawn 前 `reclaimPort(metricsPort)`（与 hub/selfNode 同族），
  堵住 `supersedeSlotTunnels` 看不见的那类幸存者（孤儿 / 登记丢失 / 控制台重启竞态）——
  metrics 端口既是 `--metrics` 的 bind 目标、又是 `/ready` 的探测目标，被占着会**同时**造成
  「新隧道 bind 失败」与「就绪读数读自旧僵尸」。后者另加一道：**就绪归属**
  ——`hub.ts` 的就绪判定改为「**本进程持有该端口** ∧ /ready 200」，算法是
  `core/proc.ts::portOwnedBy(pid, port)`（唯一实现；名字从早期的 `tunnelOwnsMetrics`
  改成中性名，因为 hub-server / worker_server 也要用它——见下一条）。
- **就绪归属推广到所有「独占端口的组件」**（同日追加，用户点名「监督器那条路径也要」）：
  `ProcSpec` 新增可选字段 **`ownsResource?: (pid) => Promise<boolean>`**，声明的三处：
  `hubServerSpec`（hub 端口）、`cloudflaredSpec`（metrics 端口）、`workerServeSpec`（push 端口）；
  **监督器**（`server.ts::restart`）与**启动步骤**的就绪判定都变成
  「`ownsResource`（未声明 = 不阻塞）∧ `healthy()`」。为什么监督器同样需要：它杀旧 pid 后
  紧接着拉起同一条 spec，若新进程 bind 失败（EADDRINUSE / python 侧双监听守卫拒绝）**早已退出**，
  而端口上的旧实例照样答 `/ping` / `/ready` ⇒ 监督器会把**僵尸的 200 记成「重启成功」**：
  账本写新 pid、实际服务的是旧进程——这正是 hub-server 重启事故的相位（账本 pid ≠ 服务者）。
  未就绪时的日志会点出归因（“新实例未持有该端口”），而不是只报「45s 未就绪」。
- **`portOwnedBy` 的空清单必须用 TCP 探测二次区分**（同日发现并修，否则语义荒谬）：
  lsof/netstat 无输出有两种含义——**根本没人监听**（⇒ 新进程显然没拿到端口 ⇒ **false**，
  这正是要抓的那类）与**列举不出归属**（⇒ 探测不可用 ⇒ **true**，不判死，否则工具缺失会让
  所有组件启动失败）。有清单时只认「包含自己」。fail-closed 只落在「确知不是自己」那一侧。
- **监督器重启路径不接 `reclaimPort`**（保留的刻意选择，非残留）：它杀的是账本里确切的
  pid、紧接着拉起同一条 spec，没有孤儿窗口（kill 失败时回收也一样杀不掉），故不回收、只核归属。

---

### §2026-09-17-job-fail-report（2026-09-17，节点**确定性**失败必须带原因回传控制面：`POST /jobs/{id}/fail` + `/result` 410 终局）

- **背景（真缺口，用户 2026-09-17 提问暴露）**：云机确定性失败（bun 装不上 / TS 运行时取不到 /
  argv 非法）此前只落在**云机日志**里。pull 侧 `worker_loop` 的 `except ProtocolError` 只打一行
  「REJECTED … skip (not retried)」——**不回传、不还租约**，训练侧只能等 `wait_job` 25 分钟超时，
  读到的是「超时」而不是「bun 缺失」；push 侧节点 `worker_server` 用 **500** 报 failed，而 500 在
  `push_client.wait_result` 里被当**瞬时错误**重试到 1800s 预算耗尽。两条路都把「确定性能力缺失」
  伪装成「网络/排队问题」，且每次重试再白烧一个超时窗口。
- **备选与否决**：① *只把云机日志写得更清楚*（否决——训练侧读不到，人的第一现场是控制台，不是云机
  stdout）；② *把确定性失败并进既有连败/降级链*（否决——重试只会撞同一堵墙，且
  `--remote-degrade-after` 会把上云轮静默切到本机 PPO，而上云轮**没有本地 shard**，降级即打穿）；
  ③ *启动前 smoke 探 bun 存在性*（否决——只覆盖「装没装」一类，TS 运行时取不到 / argv 非法 /
  commit 不符同样要回传，且探测本身多一次往返）；④ *调小 `wait_job` 超时预算*（否决——治不了
  「原因不可见」，还把真慢的云端 PPO 误杀）。采用：**失败即终局 + 原因随行**。
- **契约（硬要求）**：`POST /jobs/{id}/fail`（bearer 鉴权；活租约须持有人；`reason` 必填非空；
  体 ≤ 64KB）= 节点判定「这个 job 在这台机器上跑不成」→ 落 `fail.json`（**首写锁定**：已有结果
  不收失败、首个原因胜出；原子 tmp+replace）→ ① `GET /jobs/{id}/result` → **410 + 原因**
  （不是 404「还没回来」、不是 5xx「瞬时错误」）；② `/status` → `state="failed"` + 原因；
  ③ 该 job **不再回池**（`claimable_job_ids` 排除——换节点只会重演同一失败）；④ 账本追加
  `job_failed`（带 worker 身份：多机共用同一 token，这是定位现场的唯一线索）；⑤ 训练侧
  `JobFailedError` → **第一次**就写 `gate_verdict: ABORT`（真原因入判决）+ 停腿，不消耗连败
  配额、不降级。**重发同 job（同幂等键 → 同 job_id，逐轮重试走的正是这条路）由 `publish_job`
  清掉 `fail.json`**——不清 = 「失败即终局」把重试永久钉死（无人认领 + 立刻 410），这是两条
  语义共存的**唯一**接口。
- **名词纪律**：只有**确定性**失败（能力缺失 / 协议级拒收）走这条路；瞬时失败（网络 / 5xx）仍走
  `release` 回池、**不报** `fail`。搞反的代价单边且严重：瞬时失败报成终局 = 可恢复的 job 被钉死；
  确定性失败报成瞬时 = 白烧一个超时窗口（本次要治的病）。`CodeChangedError` 刻意不报——它靠
  重启进程 + 租约回池自愈。
- **落地**（9 个文件，逐处行为见 `docs/nn/remote-transport.md` §9）：protocol（`FAIL_NAME`/`JobFailedError` 带
  reason/kind/detail）、hub_server（端点 + 首写锁定 + 池排除 + 410 + `status=failed` + `job_failed` 账本）、
  hub_client（`report_job_failure` + 立即抛 + `publish_job` 清标记）、worker / worker_server（**500→410**）/ push_client、
  `trainer/loop_steps.py`（首败即 ABORT + `_push_job_round` 不再包成 RetryableError）、dashboard `ppo-queue.ts`
  （`job_failed`/`fail.json` 不算排队超时；账本读法改 **last-write-wins**——重发同一 job 又该被盯排队，
  旧口径会把它永久当已关闭）。回归：`test_job_fail_report.py`（9）+ `test_remote_degrade.py`（2）+ dashboard（2）。
  实测（2026-09-17）：`wait_job` 从「等满 25min」变为**秒级抛错**（整个用例含起服务仅 0.52s）。
- **违反后果**：删掉 `publish_job` 的清标记 ⇒ 重试被永久钉死（整条腿再也跑不起来）；去掉池排除 ⇒
  每个节点轮询都重演同一失败；`worker_server` 退回 500 ⇒ 训练侧重新等满 1800s；把确定性失败并回连败链 ⇒
  上云轮静默降级打穿（无本地 shard 可训）。
- **遗留（未做，不写成已做）**：真远程轮次的端到端验证（本机无节点可跑）；节点侧 preflight
  **硬门**（bun 版本对账不匹配直接拒单，计划 §5.3）仍只有记录与日志。

---

### §2026-09-17-goalnn-halfoffline-run（2026-09-17，半离线整段：云机领一次就自主跑完，产物可打包下载；hub 失联不影响）

- **背景（用户需求，2026-09-17 两次确认）**：现状是 **hub 拥有迭代循环**——每轮 publish 一个 job、
  节点跑一轮就回等；hub 一断，云机除了等无事可做。用户要的是：云机领到（课程 + 初始权重 + 代码）
  后**即使本机 hub 一直失联**也能全程自主跑完，并以 Kaggle/Colab 官方方式（工作目录产物 zip）交付
  **逐轮**权重与指标。用户口径（三问已答）：一次领 = 整段；逐轮权重/指标/可续跑；**不在云上跑评估**。
- **备选与否决**：① *把 hub 的迭代循环抄一份到云上*（否决——`build_pairs`/`build_rollout_cmd`/课程重建
  各有**唯一**一份，抄一份就是造第二个真相）；② *等 hub 重连再逐轮问*（否决——正是要治的病）；
  ③ *产物边跑边 POST 回 hub*（否决——失联时 POST 必失败，产物会跟着丢；产物必须落**本机**，回传尽力而为）；
  ④ *新写一条「段」执行链*（否决——本轮语义与 kind=iter **逐字段同构**）。采用：**kind="run" = kind="iter"
  的延长**（同一轮 + 一个计划尾巴）。
- **契约（硬要求）**：① `plan.json`（`worker/plan.build_plan` + `dump_plan` 规范序列化）随 payload 下发，
  manifest 记 `plan_sha256`；节点在**跑第一局之前**过三道门——sha256 / 形状（`validate_plan`）/
  **全段对集指纹**（`plan_pairs_fp` 重放每一轮），任一条不符就一局不跑（跑到半途才发现语料漂了，
  已经产出一批不可信 shard）。② 计划只带「纯函数入参 + argv 模板」：对集靠 `build_pairs` 重放，逐局
  argv 只做四个动态 flag 重定向 + 自定义关 `--stage-json`（重定向不认识任何导出器细节）；发布期自检
  保证「重放 == 真 args」且「重定向对模板恒等」。③ 产物目录是**唯一**长期记录、**中断即有效**：
  `it-NNN/weights.json` + `opt.tar`（Adam 动量，缺它续训静默归零）+ `metrics.jsonl`（一行一轮）+
  `state.json` + `LATEST.zip`/`artifacts.zip`；TS 运行时随产物携带 ⇒「只下载产物 zip」的机器也能续跑。
  ④ 末轮形状 + `iters` 明细回传 ⇒ hub 侧落位链**零新代码**（三个指纹逐字段对的是本 job 自己）。
  ⑤ 续跑判据 = `run_id` + **磁盘上 plan.json 的 sha** + 该轮权重在盘（自描述，见下）。
- **两个被测试抓出来的真缺陷（都写进回归）**：① `ArtifactStore.start` 曾用**调用方传入**的计划 sha 做
  续跑判据，而目录写盘的是另一份格式（hub 走 `dump_plan` 规范形）⇒ 新会话拿着同一目录永远算不出相等
  的值，每次都被当成**新段**从 `start_it` 重跑——「关掉会话明天接着跑」静默退化成重跑。改为**写盘后
  再算**。② 起点快照曾往 `metrics.jsonl` 写一行（无 agg/report），使「账本一行 = 一轮、it 唯一」失效，
  逼下游用「过滤掉没有 report 的行」绕开——用过滤器掩盖一条本不该写的行。改为起点只落 checkpoint **不记账**。
- **开关与缺省**：`--run-iters N`（>0 一次领 N 轮；<0 到课程末尾）> `courses.<课>.run_iters` >
  `rl.run_iters` > **0 = 关**（历史行为逐字节不变）；等待上限 `--run-wait-sec` > `rl.run_wait_sec` > 8h
  （≈Kaggle 单会话上限）。要求 `--ppo remote`。段尾那一轮照常走本机结算（iteration 事件 / eval 派发 /
  归档），**段中间那些轮不派发本机 eval**——其权重不在本机归档，拿活指针充 W(it-1) 正是 P0 修过的
  「eval 标签超前一轮」。逐轮明细落成一条 `run_segment` 事件。
- **违反后果**：让云机自己算下一轮 ⇒ 第二份对集实现；省掉对集指纹门 ⇒ 产出不可信 shard 后才发现；
  产物只留 hub ⇒ 失联时产物与训练一起丢；`opt.tar` 缺失 ⇒ 续训静默丢 Adam 动量（D5）；用传入 sha 做
  续跑判据 ⇒ 每次续跑都重跑（本条抓出的缺陷）。
- **遗留（未做，不写成已做）**：真云端（Kaggle/Colab）端到端跑一次（本机无 GPU 节点）；段内**进度上报
  到控制台**（长段期间只有等待，逐轮指标要等段尾）；控制台启动弹窗的 `run_iters` 选项（现只有 rl-config /
  CLI）；push 传输等待预算仍 1800s（半离线的自然形态是 pull）。
- **落地**：`biz/plan.py`、`remote/artifacts.py`、`remote/run_loop.py`（含无 hub 续跑 CLI
  `python -m remote.run_loop --artifacts <dir>`）、`common/protocol.py`、`remote/worker.py`、
  `remote/hub_client.publish_job`（计划进 payload）、`trainer/loop_steps.py`（段长解析 + `_remote_run_segment`
  + `wait_timeout_sec`）、`trainer/loop_core.py`（段优先 + 跳过中间轮 eval 派发）、`biz/cli.py`。
  回归：`test_plan.py`(8) + `test_run_loop.py`(11) + `test_run_segment.py`(12)；细节 `docs/nn/remote-transport.md` §10。

---

### §2026-09-17-goalnn-offline-task-bundle（2026-09-17，全离线任务包：hub 导出 → Kaggle/Colab 上传 → 云机自主跑完；包是搬文件不是配网络）

- **背景（用户需求，2026-09-17）**：「hub 支持打包导出训练任务（课程、初始权重、代码），以
  kaggle/colab **官方支持方式**上传云机后，云机全程自主完成训练，并以官方方式提供产物打包下载；
  若中途能连上 hub，云机自动恢复产物在线回传」。半离线（`kind="run"`）已经解决了「云机不依赖
  hub 也能跑完 + 产物落盘」，但**任务本身还在网络上**（云机要轮询 hub 领 job）——全离线要的是
  「hub 关机也能开工」。
- **备选与否决**：① *让云机 clone 仓库 / pip 装依赖*（否决——官方入口是「数据集 / Drive / 文件
  上传」，不是「配网络」；rollout 用 TS、训练用 torch，装环境本身是一整天）；② *拆成一堆 curl +
  环境变量*（否决——把「搬文件」变成「配网络」，正是要消除的东西）；
  ③ *导出时在 hub 登记 job 并把 token 塞进包*（**部分否决**：包会四处搬运，凭据不进包；导出也
  不该以 hub 可达为前提）；④ *重建一份 manifest 而不复用训练侧的*（否决——解析者只有训练侧一份）。
  采用：**单 zip + 两条命令 + 逐件 sha 对账**；token 走 Kaggle secret / `--hub-token-file`。
- **契约（硬要求）**：① 包内 = 跑完整段所需的一切：`plan.json` / `manifest.json` /
  `init_weights.json` / `opt.tar`（Adam 动量，缺它续训静默归零）/ **`code.zip`**（同 commit 的
  python + TS 源码——云机没有仓，`build_pairs` 的重放靠它成立）/ `ts_code.zip`（rollout 运行时）；
  `task.json` 是索引（逐件 sha256 + 字节数 + run_id + it/end_it + hub_url）。② 导入 = 铺成**可直接
  续跑的产物目录**（`it-{it}/weights.json` + `opt.tar` + `ts_code/`），随后
  `python -m remote.run_loop --artifacts <dir>` 即可；`run_loop --bundle <zip>` 一步到位。③ 包是
  **不可信输入**：越界成员（zip-slip：绝对路径 / `..` / 盘符）、magic 不符、任一件 sha/字节数不符
  一律**拒收且一局不跑**。④ 导出侧三道自检：计划 sha 与 manifest 不符 / 缺 code.zip / 缺
  ts_code.zip 都拒导（缺件的包在云上只会以更难懂的方式失败）。⑤ 无 hub 运行**必须有代码快照**：
  standalone 入口硬门（`code.zip` 或 `code_cache/<sha>/` 命中二者其一），否则拿空 base_url 去下载、
  报一个跟真因无关的错。⑥ 导出**不记账本、不进待领池**（`publish_job(register=False)`）：这条腿的 job
  没有人会来领，记一条 `job_pending` 只会让控制台显示一条永远等不到工人的任务。
- **轮次对齐（最容易错的一处）**：loop 的 `it` = 已完成的下一轮 = 包里要跑的**第一轮**，所以
  `plan.start_it = it - 1`（区间语义是 `start_it+1 .. end_it`）、`max_iters = n`（**不是 n-1**：
  这里没有「job 自己那一轮」要扣——那一轮已由 hub 跑完，`args.out` 就是它的产物 = 包的起点）。
- **违反后果**：把 `code.zip` 换成就地仓库 ⇒ 云机与 hub 的代码版本可以不一致，而 shard 血缘、
  `wver`、`pairs_fp` 全都建立在「同一 commit」上；不逐件对账 ⇒ 一次截断的搬运变成一堆无法归因的
  怪结果；standalone 不卡代码快照 ⇒ 空 base_url 下载报错把真因藏起来；导出记账本 ⇒ 控制台出现
  永远等不到工人的 job（并可能被别的节点领去做错事）。
- **遗留（未做，不写成已做）**：① **自动补传**（用户同一条需求的后半句）——设计已定：
  云机每轮 best-effort `POST /offline/artifact`（权重 + 指标，按 `(run_id, it)` 幂等，
  first-write-locked；含轮末 `POST /offline/result`），`GET /health` 做轻量探活，连不上静默跳过，
  产物目录里 `delivered.json` 记已投递项；hub 侧落在 `<job_root>/offline/<run_id>/` 并记
  `offline_artifact`/`offline_result` 账本事件；token 走 secret 不进包；② 真云端（Kaggle/Colab）
  端到端一次（本机无 GPU 节点）；③ 控制台入口（导出按钮 / 进度显示）。
- **落地**：`remote/bundle.py`（导出/导入/索引/README/zip-slip 防护）、`remote/run_loop.py`
  （`--bundle` 导入即跑；代码与 TS 字节走 `preloaded`；standalone 的代码快照硬门）、
  `remote/hub_client.publish_job(register=False)`、`trainer/loop_steps.py`（`--export-bundle` 导出钩子 +
  `BundleExportedError` 干净退出）、`trainer/loop_core.py`、`biz/cli.py`。回归：`tests/remote/test_bundle.py`(7)。

---

### §2026-09-17-goalnn-offline-reconnect-delivery（2026-09-17，产物补传：中途能连上 hub 就自动恢复在线回传；不可影响训练是唯一硬约束）

- **背景（用户需求，2026-09-17）**：全离线任务包（上一条）交付了「hub 关机也能开工」，需求的后
  半句是「如果训练中途发现可以联通 hub，云机也能自动恢复产物在线回传」。补传 = 产物目录之外
  的**第二份拷贝**（产物本来就已经落在节点本地目录），让控制面不必等人搬 zip。
- **备选与否决**：① *新增无鉴权 `GET /health` 探活*（否决——探针要回答「我能不能用这条链」，
  只证可达会让「token 配错」在第一次上传 ~1.9MB 后才暴露，且多一个向公网泄露「hub 在线」的
  端点）；② *逐轮产物覆盖写*（否决——同一轮权重是不可变快照，覆盖 = 谁先到谁定义历史，而补
  传天然会重传）；③ *自定义裸二进制容器*（**部分否决**：比复用 `encode_weights_json` /
  `encode_opt_tar` 省 33% 体量 ≈0.5s/轮，但要多养一种容器格式 + 两端实现；best-effort 旁路不
  值这个复杂度）；④ *坏 token 每轮重试*（否决——D9 是「同 IP 五次无效鉴权封 3600s」，等于
  自己把自己封掉，且配置错重试一百次也不会对）；⑤ *把补传做成一种 job*（否决——这条腿没有
  job 也没有租约，记 `job_pending` 只会让控制台显示一条永远等不到工人的任务，还可能被别的
  节点领走）；⑥ *把补传做成逐字节续传/断点续传*（否决——整轮 ~1.9MB，代价大于收益）。
- **契约（硬要求）**：① **训练永不因网络停摆**：`sync()` / `deliver_result()` 永不抛（传输异常
  收在 `_post` 里，异常冒到外层会跳过 `_save_ledger` ⇒ 已投递的轮次没落盘、下次整批重传）；
  没有重试预算、没有退避等待、没有阻塞调用。② **重启续投**：`delivered.json`（原子写）是唯一
  记账，`pending()` = 「磁盘上有权重且不在记账里」——**第一次连上时把之前攒的积压一次补齐**。
  ③ **幂等 + 首写锁定**：hub 按 `(run_id, it)` 落盘，重复投递回 `duplicate`（200，**不改写**；
  回 409 会让节点每轮把已投过的再传一遍）。④ **不可信输入边界**：`run_id` 是 hub 侧目录名 ⇒
  `sanitize_run_id`（只放行 `[A-Za-z0-9][A-Za-z0-9._-]*`、≤64、拒 `..`、非字符串即非法）；权重
  指纹须与实收字节相符；账本行自称的指纹也须与权重相符（不一致 = 产物目录自相矛盾）；体上限
  在声明长度上挡（413）。⑤ **401/403/400/413 → 本会话停用**（配置/形状问题，重试无意义）；
  5xx / 网络异常 → 只记日志（节流），下轮再试。⑥ **逐轮落盘之后才补传**（先自洽，再尽力
  出网），一次 `sync()` 有上限（`SYNC_CAP=4`），积压留给下轮。
- **违反后果**：补传一旦能阻塞或以任何方式上抛，就会把「产物落在节点本地即交付完成」这条
  本已成立的契约毁掉（网络变成训练的必要条件）；不首写锁定 ⇒ 重连/重启/重试会改写历史产物；
  `run_id` 不净化 ⇒ hub 上任意文件写；坏 token 每轮重试 ⇒ 自己把来源 IP 封一小时。
- **遗留（未做，不写成已做）**：① 真云端端到端一次（本机没有节点：整条链只在真 HTTP 端点 +
  替身 `run_job` 上跑过）；② 控制台显示补传进度（账本已有 `offline_artifact` / `offline_result`
  事件，读方未接）；③ push 模式节点侧没有 hub 地址 ⇒ 该形态默认不开补传（需要显式配 URL）。
- **落地**：`remote/offline_deliver.py`（新：探活 / 积压扫描 / 逐轮投递 / 段末摘要 / 记账）、
  `hub/server.py`（`POST /offline/artifact`·`/offline/result` + `store_offline_*` +
  `offline/<run_id>/` 落位 + 账本审计事件）、`common/protocol.py`（`sanitize_run_id` + 契约常量）、
  `remote/run_loop.py`（逐轮/收尾钩子 + `--hub-url`/`--hub-token[-file]`/`BATTLE_HUB_TOKEN`）、
  `remote/worker.py`（kind=run 默认开启）。回归：`tests/remote/test_offline_deliver.py`(16)。

---

### §2026-09-19-goalnn-slot-cap-5-and-loud-rejection（2026-09-19，plan R3-1：课程上限 5 + 越界槽位响亮拒启）

**背景**：用户口径「允许同时训练多个课程，上限先设为 5」（2026-09-18），而实现是
`dashboard/src/core/slots.ts::SLOT_COUNT = 4`，且 `slotOf` 对**越界值也静默回落 0**。
两者叠加 = **第 5 门课必然越界，然后静默用第 1 门课的 push 端口**：两门课的本机 push
互相顶掉，而且没有任何一行日志说这件事（只有端口占用冲突能间接看出）。这是真 bug，
不是「缺功能」。

**定案（三件事，都在 `slots.ts` 一个聚合点内）**：

1. **`SLOT_COUNT` 4 → 5**（= 用户口径的并行课程上限）。hub/隧道自 2026-09-18 起是单实例，
   槽位不再决定 hub 端口——它只剩「本机 push（worker_server）端口」与历史 metrics 命名，
   所以「槽位数 = 可并行课程数」是准确的语义，不存在第二个上限要同步。
2. **越界/非法槽位响亮拒启**（`slotOf` 抛错，点名课程 + 越界值 + 合法范围 + 总数）：
   未配置（`undefined`/`null`）⇒ 仍旧回落 0（legacy 单课行为零变化，§0.5-4）；
   **配置了非法值** ⇒ 报错。"只有未配置才回落"是本次要钉死的边界（旧注释与实现不符
   已在 `slotIssue` 的 docstring 里写明）。
3. **`slotError(cfg)` 配置级守卫 + 接进 `saveConfig`**：除非法槽位外，还拒绝
   **两门课显式配到同一槽位**（那才是撞端口的病根，比单课越界更早发生）并点名双方；
   未配置槽位的多课配置不拒（升级路上常态）。与 `capacityError` 同契约（null = 通过）。
   `allSlotPorts`（端口兜底清场清单）随 `SLOT_COUNT` 自动扩容，无需另改。

**取舍**：没有做「让课程数与槽位解耦」（plan R3-1 的备选）——hub/隧道已单例后槽位本就
只剩 push 端口，加一层抽象只会多一个概念；上限 5 与用户口径一致，越界现在响亮，成本为零。

**回归（先红后绿，§7）**：`dashboard/tests/training-multi-course.test.ts` 新增 W7 共 7 例
（上限 ≥5 / 5 门课 push 口互异且第 5 门不再回落 0 / 越界与非法值（5、-1、1.5、"2"）点名拒启
且 `slotPort` 同样响亮 / 未配置仍回落 0 且共享 hub 地址不受影响 / `allSlotPorts` 满 5 槽无重复 /
两课同槽位点名双方 / `saveConfig` 拒落盘且磁盘保持原样）。复现证据：修前该块 **4 红**
（`SLOT_COUNT` 实测 4、5 门课只算出 4 个端口、`slot: 4` 不抛而返回 0、`slotError` 不存在），
修后该文件 **35 pass / 0 fail**（W7 全绿）；dashboard 全量 **574 pass / 0 fail** + `tsc --noEmit` 干净。

---

---

### §2026-09-18-goalnn-multi-course-single-hub（2026-09-18，用户指令：多课程并行训练流程与操作重组；单进程服务所有课程 + hub 队列 + 分课程权重缓存）

- **背景**：多课程并行（`docs/multi-course-audit.md` / plan multi-course-parallel-training）当时定的形状是**课程 = 并行单元**：每门课各一套 hub-server / cloudflared / trainingLoop / localWorker / workerServe 进程，端口按槽位 `base + slot*10`，账本按课程键控。它解决了「第二课覆盖第一课登记」那类串账，但代价是进程数按课程线性增长（5 课 = 25 个进程），且 **hub 完全不知道「课程」这回事**（`--job-root`/`--jsonl` 都是每课程路径），所以没有跨课程的调度面：一门课积压 20 轮就独占自己的 hub，别的课的 worker 空转。
- **用户要求**（本次）：① 上限先设 5；② hubserver/trainingloop/selfNode/cloudflared **各只需一个进程**；③ hub 设 PPO 任务队列（push 按队列顺序推给空闲 worker，推送超时回落队首改推其它 worker；pull 按队列顺序分发给请求者）；④ 离线模式课程不实时派发 PPO、但接收 it 权重/指标回传；⑤ rollout 集群按课程缓存最近权重，避免同一份权重多次传递；⑥ 并行课程数 < PPO worker 数时用单课程那样的竞速；⑦ 面板重组（课程 select 不锁死、在训课程高亮等）；⑧ e2e 保证畅通。
- **决定（P1 已落地部分）**：
  - **单 hub 多课程 = 一个进程托管 N 份 `_JobStore`，磁盘契约逐字节不变**（每课程仍是 `tmp/<course>/remote-jobs` + `training_log.jsonl`）。这是本设计最关键的取舍：多课程只是「同一进程里多挂几份账本」，不是换一套磁盘约定 ⇒ 既有工具、既有 100 个单课程 hub 用例、`tmp/<course>` 约定全部照旧，回滚只需改启动参数。
  - **调度面 `_HubQueue`**：每课程一条 FIFO（沿用发布序）+ **跨课程轮转**（`rotation_order`，从上次派发的下一门开始——否则一门积压把其它课饿死）；**离线课程不参与实时派发**（只收回传）；`active_courses()`（非离线且有待领或在飞）是竞速分母。
  - **超时回落队首 + 改为派给别的 worker**：`claim` 在回收过期租约时记下「谁跑死的」（`_stale_holders`），队列在**还有别的活跃 worker** 时把该 job 避开那位前持有人（`may_avoid_stale_holder` 是闸，身份比对在 store 内——在队列层先读 stale 记录会踩时序，实测恒为空、避让永不生效）。独苗时恒允许自领（否则那台 worker 永远空转）。
  - **竞速口径改为按课程数**：`race_decision(..., active_courses=N)` 要求「窗口内不同 worker 数 **严格大于** 在派发课程数」。缺省 `active_courses=1` 时与旧口径（≥2 worker）**逐字节等价** ⇒ 旧调用与旧用例不变。多 hub worker 仍是安全条件的一票否决（scope 不随课程数放宽）。
  - **鉴权面提取为 `_AuthGuard` 且进程级一份**：多课程下不按课程各算一套失败计数（否则「同来源 5 次无效鉴权」的封禁阈值变成 5×N）；`_JobStore` 继承它，旧调用不变。单课程队列**借**那一份 store 的鉴权/竞速/停机状态（不是洁癖：既有用例会在 store 上预热封禁态再发 HTTP）。
  - **补传按课程归属**：`POST /offline/artifact|result` 的课程归属顺序 = 体里的 `course`/`course_name` → `?course=` → 已有 `offline/<run_id>/` 的课程（补传天然重传续投，第一条建目录后续自动归位）；归不到 → 400 且点名该填哪个。
  - **权重桶按 (course, kind)**（rollout 集群那一半）：改造前 5 门课的新 sha 全挤进同一个 `rollout` 桶（64 桶 LRU 被分摊，历史深度掉到 ~13 轮，慢节点回来取旧权重就 409）。纯逻辑出列到 `tools/agent/weight-buckets.ts`（可单测）。查找顺序 = 本课桶 → 旧单课程桶 → 任意同 kind 桶（sha 内容寻址 ⇒ 同一份字节），因此**升级顺序自由**（新训练侧 + 旧 agent / 旧训练侧 + 新 agent 都不破）。课程身份走**进程级环境变量 `RL_COURSE_NAME`**（在 `worker/config.apply_course` 里挂——那是训练进程唯一知道课程名的地方；出口散在 6 个文件的闭包里，逐点穿参要改十几个签名且每加一处都要记得再穿）。
  - **避免同一份权重多次传递** = 上传前预检 `GET /v1/weights?sha=&kind=&course=`（命中返回 `cached:true`，调用方连体都不传）；任何不确定（旧 agent 404 / 5xx / 空 sha）一律**保守上传**——少传一次是省流量，错判不传是 `409 wver not cached here` 停活。
  - **CLI**：`--course NAME[=online|offline]`（可重复）+ `--traj-root`（派生每课程 job-root/jsonl）；`--job-root`/`--jsonl` 保留为单课程旧形状，两者同时给 = 响亮拒启。观测面新增 `GET /admin/queue`（每课程 深度/在飞/心跳/队首 + 轮转游标 + 两个竞速判据数）与 `GET|POST /admin/courses`（看课程表 / 热切 online|offline，volatile）。
- **备选与否决**：把课程状态做成「无状态执行器 + 任务队列」（用户 2026-09-18 追问的方向）——**不作为本轮**：它要求把 12 个跨轮内存变量逐个迁到磁盘并把门禁语义从「内存计数」改成「扫账本」，是一次独立的、风险集中在**审计**上的改造（漏一个 = 静默语义漂移），已定为本轮之后的 P2（形态由用户拍板 = 迭代任务化；验收 = 「断开续跑 == 连续跑，逐字节等价」）。逐调用点加 `course` 参数而不是进程级 env —— 否（十几个签名 + 每加一处都要记得穿，且「这个进程是哪门课」本就是进程级身份）。给权重上传加「先 HEAD 再 POST」之外的第三条路（只在 hub 侧做去重）——否，白传发生在**训练侧到节点**这一段，hub 管不到。竞速的 auto 判据保留「worker 自报 scope」——是（它同时挡住「worker 还配着旧 hub」这类现场，见同日另一条）。
- **违反后果**：让多课程退回「每课一套进程」⇒ 进程数线性增长且无跨课程调度（一门课的积压独占自己的 worker 池）；把「找不到归属」写成空串而不是 None ⇒ 单课程队列（课程名**就是空串**）每一次 `/jobs/next`/补传都 500/400（本次实测踩过两次）；在队列层判 stale 身份 ⇒ 避让永不生效、超时过的 job 只会还给跑死它的那台；按课程各存一份鉴权计数 ⇒ 封禁阈值 5×N；按课程各存一份权重桶却让旧调用方落错桶 ⇒ 慢节点 409 停活（因此保留旧桶 + 同 kind 兜底查找）。
- **落地**：`nn-training/common/protocol.py`（`COURSE_MODE_*`/`COURSE_MODES`/`parse_course_arg`/`rotation_order`/`may_avoid_stale_holder`/`race_decision(active_courses)`）、`nn-training/hub/server.py`（`_AuthGuard` 提取、`_JobStore` 租约持有人身份 + stale 避让 + `inflight`、`_HubQueue` 调度面、`as_hub` 兼容包装、`make_server` 双形状、`/admin/queue`+`/admin/courses`、补传按课程路由、`--course`/`--traj-root`）、`nn-training/common/distribution.py`（`COURSE_ENV`/`course_name_of`/`weights_cached_on_node`/`post_weights_cached`/`post_weights(course)`/`fetch_task(course)`）、`nn-training/biz/config.py`（`apply_course` 导出进程身份）、`nn-training/rl/{eval_dispatch,batch_eval,dispatch,queue_local,bc_eval}.py`（改用带预检的上报）、`tools/agent/weight-buckets.ts`（新，桶纯逻辑）+ `tools/agent/sampler-agent.ts`（按 (course,kind) 分桶 + `GET /v1/weights` 预检 + 任务 URL 带 `course`）；回归：`nn-training/tests/hub/test_multi_course_hub.py`（17 例）、`nn-training/tests/biz/test_weight_course_buckets.py`（12 例）、`tests/agent/weight-buckets.test.ts`（13 例）。
- **本轮未做（P1 余下 + P2）**：hub 中介的 push 派发（hub 主动推给空闲 worker + worker 登记入口 + 周期 ping 探活）与训练侧 push 改走 hub；单隧道（hub/cloudflared 收敛为单例，随单 hub 自然成立）；dashboard 重组（课程 select 自由可切 + 在训课程高亮 + 队列总览 + worker 登记入口）；多课程单 hub 的 e2e；P2 = 训练循环迭代任务化。

---

### §2026-09-18-goalnn-hub-push-dispatch（2026-09-18，用户指令：hub 中介的 push 派发 + worker 登记入口 + 周期探活，训练侧 push 改走 hub）

- **背景**：P1 已把 hub 变成多课程调度器（`_HubQueue`），但派发方向仍是 **pull 单边**：只有 worker 自己来 `GET /jobs/next`。而线上 `push` 模式是训练侧**直推**云机隧道（DECISIONS §340 补充 4）——于是「队列顺序 / 空闲判定 / 超时回落 / 多课程公平」这四件事在 push 腿上**一件都没有**：训练侧只能对着几张卡盲推，一台忙就等于等它，一台死就要等满 30min 才失败。用户口径（本次）：push 模式下 hub 按队列顺序轮番向空闲 ppo worker 推送任务；已推送任务超时则回落队首并改为推送其它 worker。
- **决定**：
  - **派发权归 hub，不归训练侧**：`manifest.dispatch = "push"` 是训练侧唯一要说的话（写定者 = `--remote-transport hubpush`，或 auto + `courses.<课>.hub_push`/`rl.hub_push`）；之后 hub 认领这份活自己推，训练侧回到 `wait_job`——与 pull 完全同一条收尾链（三重校验 → 落位 → 记账），**不新增第二条客户端**。
  - **登记表 = rl-config 的 `gpu_push` 节点**（控制台的 worker 登记入口回写它），按 mtime 热重载 ⇒ 写完配置不必重启 hub；判据与训练侧 `_gpu_push_nodes` **同一把尺子**（`gpu_push` + `enabled` 缺省 true + 非空 url）。运行时增删走 `POST /admin/push-workers`（volatile，且**在重载后仍然保留**——临时挂的机器不该被一次 mtime 变化静默抹掉）。
  - **探活 = 周期 `GET /ping`**：「在线」= 答过 200 且连续失败 < 3 次；**从没答过 = 不在线**（宁可这一拍不推，也不往一台可能是死的机器上推几十 MB）；**失败但未达阈值 ⇒ `busy=True`**（状态未知必须当局忙，否则一次隧道抖动就会让调度器认为它空闲并二次推送同一门课）。
  - **挑活**：跨课程轮转（复用 P1 的 `rotation_order` 游标）+ **每课程至多一份在途**（课程内轮次有硬序）+ 只推**队首**且队首必须是 push job（不越过它推后面的——那会把轮次跑成乱序）+ 四道闸（在线 / 不忙 / 在飞 < concurrency / 不在本次避让名单）。
  - **回落 = 放租约 + 避开那台 + 立刻换人**：超时（缺省 45min 兜底）、连续探活失败、拒收（409/428）、结果入账被拒，一律走这条路。job 留在该课队首（「每课程单在途」让这条天然成立），**不是**「跑得久就抢回来重算」——那会白扔已算掉的大半轮。
  - **结果两条腿共用一个入账函数**（`push_dispatch.accept_result`）：云机 POST 与 hub 代发取回的校验（对账 → 租约 → 首写锁定）不可能一条有一条无；推模式若跳过对账，一份对不上账的结果会被静默写成一轮「看起来正常」的训练。`_post_result` 改为调用它。
  - **租约同源**：hub 代持的推送用 `claim(worker_id="push:<id>")` + 轮询期间心跳续租 ⇒ pull worker 不会把同一份活领走；`/admin/queue` 的 inflight 持有人带 `push:` 前缀，一眼分清哪条腿（避让记录也按同一身份比对）。
  - **可观测**：`GET /admin/push-workers`（登记表 + 探活态 + 在途/避让/计数）；hub 侧实测字节回写 job 的 wire 账（`record_push_wire`），训练侧 `_wire_from_result(is_push=...)` 的读法与直推**逐字一致**——两种 push 的可观测性不该一个有一个无。
  - **缺省关**（`--push` 才启用）：不打开时连探活线程都不起，既有单课程用例与线上行为逐字节不变；控制台经 `rl.hub_push` 透传（`dashboard/src/stack/specs.ts`），`--push-config` 显式指向仓库那份 rl-config（登记表住那里，指到 per-course 目录 = 登记表恒空）。
- **备选与否决**：训练侧自己维护 worker 池并推 —— 否（那是把 P1 刚收敛掉的「每个训练进程各算各的」再放大 N 倍，且多课程下训练进程看不见别课的占用）；hub 侧另写一套 job 上传 —— 否（`push_client.submit_job` 已有 v2 体 / 内容寻址 / 428 补传 / 409 退避，两条腿必须是**同一份**传输语义，否则失败分类会漂）；按「worker 自报 scope」决定要不要推 —— 否（那是 pull 竞速的判据，与「这份活该谁推」无关）；把派发做成「拉不到时才兜底」 —— 否（push 腿的队头阻塞原样保留）；「跑太久就抢回来」当超时 —— 否（PPO 一轮 10–30min，正常与卡死无法区分，抢回来 = 白扔算力）。
- **违反后果**：训练侧与 hub 各写一份 `dispatch` 字面量 ⇒ job 永远躺在队首（两边日志都很安静，最难查的一种）；「从没答过」当在线 ⇒ 往死机器上推 payload 并白等一轮；失败未达阈值不当忙 ⇒ 一次抖动触发同一门课的二次推送（两份 PPO 抢同一轮）；不卡「每课程单在途」⇒ 同一课轮次并行跑、后一轮拿到过期 init 权重；push 结果跳过对账 ⇒ 错结果静默落盘成「看起来正常」的一轮。
- **落地**：`nn-training/remote/push_dispatch.py`（新：`PushWorkers` 登记表 + 探活、`PushDispatcher` 派发拍 + 每 job 线程 + 回落、`accept_result` 共用入账）、`nn-training/common/protocol.py`（`DISPATCH_HUB_PUSH` / `PUSH_*` 常量、`push_worker_from_node` / `pick_push_worker` / `push_job_wants_hub_push` / `push_worker_id_of`）、`nn-training/hub/server.py`（`_post_result` 改走 `accept_result`、`/admin/push-workers`、`--push` / `--push-config` / `--push-poll-sec` / `--push-timeout-sec`、`record_push_wire`）、`nn-training/remote/hub_client.py`（`publish_job(dispatch=)`）、`nn-training/trainer/loop_steps.py`（`hubpush` 传输 + `_course_hub_push` + `resolve_hub_push` + wire 口径）、`nn-training/biz/cli.py`（choices 四值）、`dashboard/src/{stack/specs.ts,core/types.ts}`（`rl.hub_push` 透传）；回归：`nn-training/tests/remote/test_hub_push_dispatch.py`（14 例）、`nn-training/tests/trainer/test_remote_transport.py`（+5 例）、`dashboard/tests/hub-server-push-arg.test.ts`（3 例）。
- **本轮未做（P1 余下）**：控制台「worker 登记入口」UI（写 `nodes[].gpu_push`）与面板重组（课程 select 自由可切 / 在训课程高亮 / 队列与 push 总览）、单隧道（hub/cloudflared 收敛为单例）、多课程单 hub 的端到端 e2e（训练侧 hubpush → hub → 真 worker_server + 假 PPO）。

---

### §2026-09-18-goalnn-single-hub-single-tunnel（2026-09-18，用户指令：hubserver/cloudflared 只需要开一个进程，就能同时支持所有并行训练课程）

- **背景**：P1 的前两步（多课程单 hub 的 python 侧、hub 中介 push 派发、控制台 worker 登记）已落地，但**进程形状**还是单课程时代的：控制台按课程拉起 hub-server（`hubServers[<课>]`，端口 = 槽位算术）与 cloudflared（每课一条隧道 + 每课 metrics 口 + 同槽位接管）。用户口径（本次）：hubserver / selfNode / cloudflared 都只需要开一个进程就同时支持所有并行课程。注：**trainingLoop 不在本次范围**——它是「有状态会话」（进度指针 / torch 与 Adam / 在飞任务集 / 资源占用），收敛成单进程要先把会话改成任务队列，属 P2；本轮只动 hub 与隧道这两条「无状态中介」。
- **决定**：
  - **共享槽 = 空串 `''`**：hub/隧道在账本里仍住 `hubServers` / `cloudflareds` 两张表，槽固定 `''`（沿用既有的「无课程槽」，语义正好重合：共享实例不属于任何单门课）。**所有读写一律经 `core/registry.ts::scopeOf(key, course)`**（唯一归一入口）。为什么不改成扁平单例键：旧账本里的 per-course 条目必须继续**可见、可枚举、可停止**（静默失监督是事故），共用一张表天然做到。
  - **课程表从盘上发现，不做注册**：hub 加 `--discover`，扫 `<traj-root>/<课>/{remote-jobs,offline}`，**新鲜窗口**（1h）内的自动登记、登记后不撤销。训练侧把 job 发布到 `tmp/<课>/remote-jobs` 就是「这门课在跑」的文件系统事实（hub 与 trainer 共享同一份盘）——再加一条 HTTP 注册旁路就是「会失败、会乱序、会忘了调」的第二事实源，而漏注册的后果是那门课**永久饿死**（跨课程轮转表里没有它），表面却一切正常。扫描有两处触发：`claim_next()` 前置（带 2s 最小间隔闸，新课程下一次轮询就能被领到）+ 后台节拍线程（5s，push 模式/无 worker 时兜底）。
  - **新鲜窗口而非「看到目录就登记」**：几天前的陈旧实验目录磁盘形状完全相同且同样残留 pending job，误登记会把死课程的 job 继续派给真 GPU worker（白烧租约）。窗口 1h ≫ 单个 PPO 轮次（10–30min），活课程每轮都在窗口内。
  - **单实例切换必须搬状态**：单课程时 halt / race / worker 登记 / 鉴权计数住在那一份 `_JobStore` 里（既有用例直接预热 store 字段），课程数变 2 时 `_adopt_solo()` 把它们搬到队列自己身上——不搬就是「多发现一门课，把停机达令、竞速模式、鉴权闭锁一起悄悄清了」。
  - **hub 端口 = `rl.hub_port` 基数本身**（`sharedHubPort`），隧道 metrics = 基数+1（`sharedTunnelMetricsPort`）；课程槽位此后只决定 push 端口。`slotPort(…, 'hub')` 不再有任何调用面（grep 门禁守）。
  - **旧形状换代接管**：共享实例启动前 `supersedeLegacyInstances(key)` 把所有非共享槽的旧条目**活则杀、死则清账**并点名。旧 hub 与共享 hub 服务的是同一个角色（同一棵 job 目录树），两个并存 = 双派发 / 双租约 / 结果回错家；旧隧道则在同一 metrics 口上撞车，且幸存者的 200 会被当成新隧道的就绪。
  - **旧条目拒重建（fail-closed）**：`restartSpecFor('hubServer'|'cloudflared', <非空课程>)` → null + 响亮告警。用共享 spec 去重建一个 per-course 条目等于凭空再造一个 hub。
  - **URL 是全局事实**：`writeRemoteHubUrl(url)` 只写单键 `rl.remote_hub_url`；python 侧（run_rl / run_bc）删掉「按课程回填 `rl.remote_hubs[<课>]`」那段——留着它就会把训练指向一个已不存在的每课隧道（控制台写单键，两边不一致）。
  - **配置面简化**：`resolveCfTunnel` / `cfTunnelArgs` 去掉 course 参数（一条隧道没有「谁的 cf_protocol 说了算」的问题）；`courses.<课>.cf_protocol` 读旧配置不报错但不再生效。
  - **共享在 UI 上必须标出来**：`ComponentView.shared` + 卡片「共享」徽章。不标，操作员会以为「这门课自己的 hub 停了」而重复启动。
  - **停机达令必须按课程（本轮的连带必修）**：halt / resume / status 一律支持 `?course=<课>`（空 = 全课程，供不带课程上下文的全局读取）。单课程时代「一个 hub 一份 halt 布尔」≈ 按课程；收敛成单进程后那个布尔升格为**进程级**——A 课门禁 ABORT 就会把 B 课的云机一起停掉，而被连坐的课表现只是「云机莫名停机」（最贵的一种静默故障）。故 hub 的停机态改为按课程存（`_HubQueue.set_halt(course)`，`is_halted(course)`），训练侧（门禁 `loop_guards` 经 `common.distribution.course_name_of()`、`run_rl`/`run_bc` 的 `clear_halt_on_startup`）与控制台（`hubAdminOk(cfg, path, course)`）各自带上课程名。
  - **本机 worker 与共享 hub**：`localWorker` 的 `--poll` 指向共享 hub（两个本机 worker 轮询同一地址），「领到哪门课的 job 就干哪门课的活」——job 自带课程快照，结果按 job_id 回家；隔离面只剩工作目录与日志（per-course）。
- **备选与否决**：让控制台在启动时把课程表传给 hub（`--course A --course B`）+ 新课程走 HTTP 热加 —— 否（启动顺序脆弱 + 漏调即永久饿死；盘上事实已经够用）；把 hub/隧道改成扁平单例键 + 一次性迁移 —— 否（多出来的迁移要么静默丢监督、要么逼着挑一个 per-course 赢家，收益只是「形状好看」）；看到 `remote-jobs` 目录就登记（不做新鲜度判定）—— 否（见上，误登记 = 真金白银）；每课一条隧道 + 共享 hub —— 否（同一 hub 的连接多几份出网状态，还复现 2026-09-17 的隧道回源 → 127.0.0.1 归并 → D9 闭锁连坐训练主循环）；**训练循环也一并收敛** —— 否（有状态会话，P2 任务队列改造的命题）。
- **违反后果**：拿课程槽去读写共享组件 ⇒ 「看 A 课的卡片说 hub 停了」（其实在跑）、「停 A 课把共享 hub 杀了」；不搬 `_solo` 状态 ⇒ 新开一门课静默清掉停机达令 / 竞速模式 / 鉴权闭锁；不换代接管 ⇒ 两个进程读同一棵 job 目录（双派发、双租约、结果回错家）；允许 per-course 重建 ⇒ 凭空再造一个 hub；继续读 `remote_hubs[<课>]` ⇒ 训练指向不存在的每课隧道（job 永远发不出去）；误登记陈旧课程目录 ⇒ 死课程的 job 派给真 GPU worker；停机达令仍走进程级布尔 ⇒ 一门课的门禁 ABORT 连坐停掉其它课的云机（症状是「云机莫名停机」，极难归因）。
- **落地**：python —— `nn-training/hub/server.py`（`--discover` / `--discover-sec` + `DISCOVER_SCAN_SEC` / `_HubQueue.add_course` / `_adopt_solo` / `discover` / `_course_dir_live` / `claim_next` 前置扫描 / 后台节拍线程；`--course` 显式路径与旧单课程 `--job-root/--jsonl` 行为不变），`trainer/run_rl.py` / `trainer/run_bc.py`（删 per-course hub URL 回填，只认单键；`clear_halt_on_startup(course=)` 按课程清停机态）、`remote/hub_client.py`（`set_cloud_halt(course=)` / `hub_halted(course=)`；hub 侧 `/admin/workers/{halt,resume,status}?course=`）、`trainer/loop_guards.py`（门禁 ABORT 带本课课程名）；dashboard —— `core/registry.ts`（`SHARED_COMPONENTS` / `isSharedComponent` / `scopeOf`）、`core/slots.ts`（`sharedHubPort` / `sharedHubUrl` / `sharedTunnelMetricsPort`）、`core/config.ts`（`writeRemoteHubUrl` 单键）、`stack/specs.ts`（`hubServerSpec(cfg)` / `cloudflaredSpec` 单例化 + `--traj-root <REPO_ROOT>/tmp --discover`；`cfTunnelArgs` 去 course）、`stack/hub.ts`（`hubServerHealthy(cfg)` / `stepHubServer(cfg)` / `stepCloudflared(cfg, noTunnel)` / `supersedeLegacyInstances` 取代 `supersedeSlotTunnels`）、`dashboard/src/server/actions/cloud-halt.ts`（`hubAdminOk(cfg, path, course)` 拼 `?course=` + `triggerCloudHalt` / `markCloudHaltRecovered` 按课程下发达令）、`server/api/{component-meta,views}.ts`、`launch/cli.ts`、`stack/{hub-admin,local-worker}.ts`、`web/view/console-types.ts`（`shared?`）、`web/app/panels/ComponentCards.tsx` + `web/theme.css`（「共享」徽章）；回归 —— `dashboard/tests/single-hub-tunnel.test.ts`（新，7 例：槽位唯一 / 地址唯一 + grep 门禁 / 旧条目拒重建 / URL 全局）、`dashboard/tests/training-multi-course.test.ts`（改写 W1-W4-W6-P2-P3）、`dashboard/tests/cloud-halt.test.ts`（+2 例：假 hub 上的线上字节形状 `?course=` 与「A 课停机不碰 B 课记录」）、`nn-training/tests/test_loop_gate_{nopark,soft_remediate}.py`（门禁 ABORT 断言带课程名）、`dashboard/tests/local-worker.test.ts`、`hub-server-{push,race}-arg.test.ts`、`training-port-reclaim.test.ts`、`nn-training/tests/hub/test_multi_course_hub.py`（+8 例：发现判定 5 例 + 真进程 `--discover` 主流程 1 例 + 节流/状态搬迁）。
- **本轮未做（P1 余下）**：多课程单 hub 的端到端 e2e（训练侧 hubpush → hub → 真 worker_server + 假 PPO）；组件卡片按「单例角色 / 按课程」**分组**（本轮只做到「共享徽章 + 共享槽取数」，卡片仍是同一形状）。

---

### §2026-09-18-goalnn-loopback-http-no-proxy（2026-09-18，门禁实测红：本机 127.0.0.1 请求被环境代理截走）

- **背景**：`tests/remote/test_offline_deliver.py::test_offline_endpoints_require_auth` 在全量门禁里偶发红：hub-server 日志明明白白写了两次 `401`（鉴权边界是对的），测试侧读到的却是 **502**。根因不在被测代码：本机**用户级**环境带 `HTTP_PROXY`/`HTTPS_PROXY`（指向局域网代理），而 `no_proxy` 里写的是 `127.*` 这种通配——Python 的 `urllib.request.proxy_bypass()` 只认 `host == entry` / `*.suffix` / `.suffix` 三种形式，**不认 `127.*`**，实测 `proxy_bypass("127.0.0.1") is False`。于是每一发去 `http://127.0.0.1:<hub|worker|agent>` 的请求都被送进外部代理再转回来（代理抖动/回错误页 ⇒ 502），本机训练也凭空多一跳。
- **决定**：
  - **回环地址的 HTTP 一律绕开环境代理**，实现落在唯一的 `common/net_http.py`（`is_loopback` / `no_proxy_opener` / `urlopen` 替身，与 `urllib.request.urlopen` 同签名、返回值同形）。
  - 四条本机出口全部接上它：`remote/hub_client.py::_request`（训练侧↔hub）、`remote/push_dispatch.py::_http`（hub↔GPU worker 的探活与推送）、`remote/worker.py::_request`（worker↔hub）、`remote/offline_deliver.py::_urllib_opener`（产物补传）。**非回环分支保持原样**：`net_http.urlopen` 在非回环时仍调 `urllib.request.urlopen`（保住测试的 monkeypatch 缝），`worker._get_opener()` 的显式 ProxyHandler 只服务非回环（Colab userspace 实测需求，不受影响）。
  - **判据只看 host**：`127.0.0.0/8`、`::1`、`localhost`、`*.localhost`；不做 LAN（10./172./192.168.）例外——那些在架构上不是「本机通信」，擅自绕过会改掉真实拓扑下的行为。
  - **测试侧另加一层兜底**：`nn-training/tests/conftest.py` 把**精确回环主名**（`127.0.0.1` / `localhost` / `::1`）补进 `no_proxy`/`NO_PROXY`——`proxy_bypass()` 认精确匹配，所以 8 个仍用**裸 `urllib.request.urlopen`** 打本机临时端口的既有用例（hub/worker/agent 的真实进程用例）一并脱离代理；生产侧不靠环境变量（就在 `net_http` 里）。两层分工：**生产靠代码、测试靠环境**，任一层单独失效都不会再让门禁变红（2026-09-18 实测：只改生产侧时 `test_multi_course_hub` 在满载下仍会吃到代理的 `Errno 111`）。
  - 回归（复现→修复，§7）：`nn-training/tests/remote/test_loopback_http_no_proxy.py`（6 例，含一例钉 conftest 那层环境归一）——环境代理指到**死端口**后打本机真服务，三条出口必须仍通（修复前 `ConnectionRefused`，已用临时脚本实测 raw urllib 挂 / `net_http.urlopen` 200），另有一例钉「非回环仍走 urllib 默认」。
- **备选与否决**：让运维去改用户级 `no_proxy`（写成 `localhost,127.0.0.1`）——否（改环境不修代码，换台机器/换个人就复发，且**云机侧**同样可能带着代理变量）；一处处地改 `urlopen` 调用点、不建公共模块——否（同一个坑会被下一个新写的本机 HTTP 路径再踩一次，且「哪几条出口算本机」会失去唯一答案）；把回环判断塞进 `remote/worker.py::_get_opener()`——否（那个 opener 的存在意义就是「Colab 必须走代理」，两件事混在一个函数里迟早互相破坏）。
- **违反后果**：新写的本机 HTTP 路径若直接用 `urllib.request.urlopen`，在有代理变量的机器上会**静默**多一跳并可能收到代理的 502（症状像「hub 挂了」/「worker 离场」，实际两者都好好的）；反过来，若把非回环请求也一并绕开代理，Colab userspace 那条唯一出网路径会直接断（云机取不到 job/payload）。
- **落地**：`nn-training/common/net_http.py`（新）、`remote/{hub_client,push_dispatch,worker,offline_deliver}.py`（改四处出口）、`nn-training/tests/conftest.py`（测试侧 `no_proxy` 归一，兜住裸 `urlopen` 的既有用例）；回归 `nn-training/tests/remote/test_loopback_http_no_proxy.py`（6 例）。
- **本轮未做（P1 余下的形状整理）**：组件卡片按「单例角色 / 按课程」分组（见 §2026-09-18-goalnn-single-hub-single-tunnel 的「本轮未做」）。

---

### §2026-09-19-goalnn-shared-local-worker（2026-09-19，用户指令：localWorker 也不应绑定课程）

- **背景**：R3-3/R3-5 把 hub / 隧道 / trainer 收敛成共享实例后，本机 PPO worker 仍是「每课一份」——控制台按课起 `remote_worker --poll 本课 hub`，账本住 `localWorkers[<课>]`，work 目录与日志也 per-course。用户口径：「localWorker 也不应绑定课程，**它和云端 worker 一样，只与 hub 通信（pull/push），领到任务后直接执行，完成后回传结果**」。
- **为什么这是事实而不是需求**：`GET /jobs/next` **从来不看课程**——挑活的是 hub 的队列（每课程一条 FIFO + 跨课程轮转），响应里的 `course` 只是**随包告知的观测字段**；job 的 manifest 又自带整份课程快照（`course` 字段是课程文件正文），worker 侧连 reward 函数都是照 job 快照重建的。于是「按课程键控」只产生了三样副作用：① 一份进程只能服务一门课；② 同机多份进程抢同一份队列里的活；③ 「这门课的 worker」这个不存在的归属感。
- **决定**：`localWorker` 进 `SHARED_COMPONENTS`（账本槽恒 `''`，与 hub / 隧道 / trainer 同一张表同一套哨兵），spec **与课程无关**（`course: ''`、单一 `tmp/local-worker` work 目录、单一 `tmp/local-worker.log`）。
  - **启动幂等 + 换代接管**：已在跑 ⇒ 早退报「一个进程服务所有课程」；未跑 ⇒ 先 `supersedeLegacyInstances('localWorker')`（必须在 spawn **之前**：旧形状的每课实例与共享实例服务的是同一份队列里的活，多份并存就是互相抢）再 spawn，登记固定走 `''` 槽。
  - **重建路径拒每课条目**：`restartSpecFor('localWorker', <课>)` 在共享槽为空时返回 null——绝不允许凭一条每课残留就把共享 worker「重建」出来（那是操作员从未同意过的第二个进程）。旧的每课条目由启动/停止时的换代接管收掉。
  - **离开 local 的预设不连坐**（2026-09-16 那条「切到 pull/push 后卡片仍亮绿点」的修法升级版）：停共享 worker = 本机不再执行**任何**课程的 PPO job，故只在「本课是最后一门 local 课」时才停。判据是 `stack/local-worker.ts::coursesInLocalMode`——`courses.<课>.remote_transport === 'pull'` ∧ `remote_hub_url === sharedHubUrl(cfg)`，即 local 预设写下的那两个键（`prepareCourseForSharedTrainer` 的 local 分支）。**刻意不按「同端口就算本机 hub」放宽**：云机 pull 课程写的是 tailnet 地址但同一个 hub 端口，放宽会让「把唯一的课从 local 切到 pull」永远停不掉 worker——正是用户反馈要修的那个「以为未启动却在跑」。
  - **并发语义写进卡片文案**：一份进程同一时刻只干一份活（与云端 worker 逐字同语义——想要本机并发就多起几个云端 worker）；「停止」= 本机不再执行任何课程的 PPO job（云端 worker 不受影响）。
  - **读面的终点**：至此「服务面 · 单例」= selfNode + hubServer + cloudflared + trainingLoop + localWorker，「课程面」**没有成员**（`workerServe` 走节点行）。`cardFamilies` 因此只渲染服务面一组——**这不是坏了**，故在 `component-groups.ts` 里写明，并保留 `course` 族（它是 scope 的函数：日后真出现按课程的卡片会自然落进去，不必改代码）。
- **备选与否决**：① 保留每课一份 worker——否（见上三样副作用；且多份进程的日志把「谁在干活」彻底打散）；② 给 worker 加 `--course` 按课领活——否（hub 是**单队列**模型：job 自带课程快照，过滤只会制造「某门课的活没人领」这种静默饥饿）；③ 让 worker 按课起多个实例（worker 身份轴）——否（同一台机器多份进程抢同一份队列 = 旧的竞态，只是换了个名字）；④ 顺手把 `workerServe`（本机伪 GPU 节点）也收敛为节点轴——**本轮不做**：它的端口按课程派生（`slotPort(cfg, course, 'push')`，R3-1 刚把每课 push 端口摊开防撞），与 push 目标解析耦合，值得单独一轮。
- **违反后果**：任何「按课起一个 worker」的残留路径都会让同一份 job 被两份进程抢（一个白跑一轮）；任何无脑「离开 local 就停 worker」的写法会把其它 local 课的 job 变成无人领取（**表面训练正常**——最坏的一类静默失败）；反过来把 worker 常驻留着，则会把云机 pull 课的 job 抢来本机跑（云机空转，同样『正常』）——这三点正是判据要从配置算出来的理由。
- **落地（控制台）**：`core/registry.ts`（`localWorker` 进共享表；新增 `SharedComponent` 类型让换代/停止按它窄化，不再各自写名单）· `core/types.ts`（槽位契约注释）· `stack/specs.ts`（`localWorkerSpec(cfg, venv)`）· `stack/local-worker.ts`（共享启动 + `coursesInLocalMode`）· `stack/hub.ts`（`supersedeLegacyInstances` 收 localWorker）· `server/actions/{start,stop,restart,smoke,preset}.ts` · `server/api/component-meta.ts`（单一日志路径）。回归：`tests/local-worker.test.ts`（重写为共享形状 19 例：spec 与课程无关 / 槽归一 / 账本住空串槽 / 重建只认共享槽 / **换代不碰共享实例** / `coursesInLocalMode` 的五种配置 / 接线五处门禁）· `tests/{single-hub-tunnel,web-component-groups,web-components}.test.ts`（scope 与分族同步到真值）。
- **落地（训练侧）**：**一行未改**——worker 本来就行得通（`poll_job(base_url, token, …)` 无课程参数）。新增集成用例 `tests/remote/test_local_worker_multi_course.py`(3，真 hub 进程内 HTTP + 真 worker 领活函数)：① 同一 worker 身份依次领到两门课的 job（跨课程轮转 + 响应自报 `course`）；②「先起 worker、后加课」时同一进程立刻能领新课的活；③ 形参围栏——领活链路里不得出现「课程」（哪天有人给 worker 加 `--course`，这条会红）。
- **未做（明确记录，不是漏）**：① `workerServe` 的节点轴收敛（见否决④）；② 本机多 worker 实例（worker 身份轴）——当前是「一份进程 + 云端多 worker」的并发模型；③ 真机实弹：本机 worker 领两门并行课的真实 PPO job（本轮是夹具级 + 进程内真 hub 的证据，与 R2e 同口径）。

---

### §2026-09-19-goalnn-course-worker-orthogonal（2026-09-19，用户口径：启动训练不选 pull/push 模式）

- **背景**：控制台启动一门课要在弹窗里选 Pull / Push / Local，并把选择折成**课程级传输耦合**写进 rl-config：`courses.<课>.remote_transport`（`auto|pull|push|hubpush|local`）、`courses.<课>.push_node_url`（把某课钉到某台机器）、`courses.<课>.remote_hub_url`、`courses.<课>.hub_push`。用户口径：**「启动课程训练时，trainloop 不需要指定 pull/push 模式。pull 模式是由远端 worker 自己请求，本机只需要保证 hub 在线，配以 tailscale/cloudflared tunnel。push 模式只看系统是否已经配置了 push worker 节点，界面留配置入口，节点数据存 rl-config.json」**，并强调「课程任务与 worker 节点互相正交！所有 worker 都可能接到在训的课程任务！本地 worker 与云端 worker 完全一致」。
- **决定**：**传输不再是课程属性，也不再是启动选项**——它是部署事实，由「有没有登记节点」推出来。
  - **启动编排只剩一条**：`selfNode → hubServer → trainer`（`TRAIN_START_ORDER`）。**pull 零配置**：hub 在线 + （可选）隧道就够，任何 worker 自己来领活；每次启动仍写 `rl.remote_hub_url`（pull 与 hub 派发都要它）。本机 worker 不再是「local 模式」的一部分——它是独立共享卡片，起它就参与领活，与云机逐字同权。
  - **push 只看登记事实**：`nodes[].gpu_push`（enabled）+ `rl.hub_push`（**缺省 true** = 配了节点就走 hub 中介派发）+ hub 地址/token ⇒ hub 按队列推给空闲 worker；缺任一 ⇒ 直推登记节点（按序 failover）；一个节点都没登记 ⇒ hub pull。判定是**纯函数** `stack/push-config.ts::remoteExecutionFace`（卡面徽章 / 启动详情 / 总览同一份）。
  - **课程级键全删**（类型表 + python 读面 + 写面一起）：`push_node_url` / `remote_transport` / `remote_hub_url` / `courses.<课>.hub_push`。python 侧对应：`_course_push_url` / `_course_hub_push` 删除，`_gpu_push_nodes(token)` 不再按课过滤（登记即全部候选），`_hub_push_opt_in()` 只读全局 `rl.hub_push` 且**缺省 True**；`--remote-transport` 仍在（运维钉死一条路的最后手段），但**控制台不再代写它**。
  - **清理而非停止读取**（`pruneLegacyCourseKnobs`，启动训练时跑一次、幂等）：残留的旧键会让「新配的 push 节点永远吃不到活」或「旧指针指向死端点」——都是**静默**失败，故从 rl-config 里剃掉并记一行日志。`local_push` 伪节点条目同时清（python 的 auto 会把它当真节点）。
  - **控制台界面随之收敛**：启动弹窗**删掉模式选择与 push 凭据输入**（只剩隧道/瘦身/rollout 三个 rl-config 选项 + 降级开关 + 预演入口）；`console-state.trainerPpo` 退役；localStorage 的 `tc.train.mode` 退役；`setMode('trainer.ppo')` 响亮拒绝。**唯一配置入口 = 「push worker 登记」面板**（增删改 `nodes[]` + `rl.hub_push` 开关 + 探活两列），节点数据住 rl-config.json，hub 按 mtime 热重载；执行面徽章从「本课指向谁」换成机群级「这轮 PPO 会去哪」。
  - **冒烟预演改用 env 独占**：`REMOTE_PUSH_NODE` 一旦设置就**只有它**（登记节点一律不参与），否则伪节点失败时 failover 会把预演的 job 送去真 GPU 上跑。
- **备选与否决**：① 保留模式但默认 `auto`（少改 UI）——否（「模式」这个词本身就是误诊源：它让人以为 pull/push 是每门课的属性，而实际是机群的部署形态）；② 保留 `courses.<课>.push_node_url` 但默认不写——否（留着就有「这次启动写了没写」的二义，且用户口径是彻底删掉；N:1 共享由「登记一次、全体候选」天然得到）；③ 只删读面、保留键「以防万一」——否（`local_push` 那条仍**有读者**：留一条指向本机死端点的 gpu_push 条目会让训练静默地跑不起来，而表面一切正常）；④ 让控制台继续往 `rl.hub_push` 写 `1`——否（缺省已是开，写死反而让「显式关掉」在下次启动被覆盖）；⑤ 保留 `trainerPpo` 只为展示历史模式——否（它的唯一用途就是启动时选路，没有読者就成了一个会误导人的死键）。
- **违反后果**：任何重新引入按课程的传输旋钮（`courses.<课>.remote_transport|push_node_url|hub_push`）的改动都会重新制造「同一门课换个机器就得改课程配置」与「某课被某台机器独占」的耦合；把 `rl.hub_push` 缺省改回 `false` 会让「配了节点」不再够用（还得记得去开开关）——用户明确要的是「配了就走 hub 派发」；把 `REMOTE_PUSH_NODE` 的独占性去掉会让冒烟预演在伪节点失败时把 job 送上真 GPU。
- **落地**：训练侧 `rl/{loop_steps,loop_serve,bc_loop,cli}.py` · `trainer/run_bc.py` · 回归 `tests/{test_course_push,test_serve_course_overrides}.py`；控制台 `core/types.ts` · `stack/{course-knobs,push-config,specs,local-worker}.ts` · `server/actions/{start,preset,workers,console-state,train-smoke}.ts` · `server/api/{route,courses,overview,snapshot-cache,state-view}.ts` · `web/view/{console-types,course-overview,legacy-keys}.ts` · `web/app/{app.tsx,panels/{TrainLaunchModal,WorkerRegistry,ComponentCards}.tsx}` · `theme.css`；回归 `tests/{push-config,web-train-launch-wiring,server-actions-worker-register,server-api-state-view,server-api-route,training-shared-trainer,training-multi-course,training-train,local-worker,slim-launch-option,rollout-src-launch-option,web-components,web-app-course-overview,web-app-bc-rl-exclusive,web-app-hero-overview,web-view-trend-range,training-console-busy}.test.ts`（`push-config` 重写为「部署事实推导表 + 防回流尺子」，其中一把尺子剥注释后扫代码，因为文档注释里恰恰写着这些键已退役）。【另：本行回归列里的 `web-app-course-overview` 今 → `dashboard/tests/web-app-coursematrix.test.ts`（P2a 合并课程矩阵时面板断言迁入）。】
- **仍未做（明确记录）**：① 真机实弹——「一个 serve 进程同时带 RL + BC 并行课 + 云机登记节点」的端到端（本轮全在夹具下证明逻辑）；② `Dashboard README / docs/features.md` 里的模式说明未同步（属文档面）；③ 冒烟预演仍是「本机伪节点 + env 独占」形态——若将来支持「预演也用真节点」，需另开一轮设计（当前口径是预演绝不碰真训练）。

---

### §2026-09-19-evalcourse-dist-eval（2026-09-19，eval-course-ckpt 开分布式评估：同节点门 + 同规 stageJson）

- **背景**：判决类评估（T5/T6 体量：多权重 × 数百～800 局课程自定义关）在纯本地
  chunked 路径（一 chunk 一 fresh worker，物理核封顶）上耗时以小时计，而节点在跑
  rollout 的间隙具备 eval 能力（`evalSupport` + `stageJsonSupport`），且 m1-eval 早已
  用同一 HTTP 协议派发 eval 局。缺的是**把 eval-course-ckpt 的逐局行**（JSONL，
  `phase0-fingerprints`/`paired-pd` 消费）也搬到节点上。
- **备选与否决**：① 另起一个 dist 专用工具 —— 否，映射/汇总两套实现必然漂移；
  ② 把课程评估塞进 m1-eval —— 否，m1-eval 的行语义是 godai scorecard（stageIndex/dims），
  不带课程自定义关与逐局 Phase 0 列；③ 只靠本地并发不开 dist —— 否，节点算力闲置；
  ④ 强制显式 `--dist-nodes`（不 auto）—— 否，与 m1-eval auto-dist 同规（用户 2026-08-29
  指令：节点随时上线、每批都要吃满；`--no-dist` 显式关）。
- **决定**：eval-course-ckpt 增混合分派路径，**缺省仍是原本地 chunked 路径（行为逐字不变）**。
  节点门与 rollout/m1-eval 同源：`evalSupport ∧ stageJsonSupport ∧ bun major.minor ∧ codeHash`，
  不匹配只 skip（打印原因）不中断；局经 `mode=eval` + `kind=<rollout|none>` + `stageJson`
  （课程自定义关原文）+ `livesOverride`/`playerLevel` 派发，stageJson > 16KB 自动退回纯本地；
  回包 BCV2 manifest 顶层 → `manifestToCourseRow`（缺 Phase 0 键填零，旧节点不崩）。
  `--dist-local`（缺省 = `--workers`）保留本地份额；`--policy nn-goal` 强制本地（GOAL_* 未
  进 agent 协议）。**真相锚**：同 (stage, seed, 权重) 的 dist 行与本地行**逐字节相同**
  （2026-09-19 实测 `diff` 空；§16.6 并行==串行验收）。
- **违反后果**：节点门放宽成「能 ping 就派」⇒ 新旧代码混跑，Phase 0 列静默缺失/口径不同，
  判决用错读数；改 `export-eval-game.ts` 顶层 schema（**在 codehash-files.txt 集内**）而不
  等节点同步 ⇒ 门把全节点判 stale、dist 静默退化成本地（本条的已知代价，不是故障）；
  直接拿 dist 行的 wallSec/网络时段做节点算力对比 ⇒ 网络污染（见
  §2026-09-19-console-node-wallsec）。
- **落地**：`tools/sim/eval-course-ckpt.ts`（`buildCourseJobs`/`buildRemoteTaskUrl`/
  `manifestToCourseRow`/`nodeGateReason` + `runHybrid`）、`tools/sim/export-eval-game.ts`
  （报告顶层补 Phase 0 逐敌种列 hitsByKind/killsByKind/exposureByKind/firstHit/firstKill/
  killOrder/killerKinds；集内文件 ⇒ 需节点 resync）、回归 `tests/eval-course-ckpt.test.ts`
  （纯函数对拍）+ 实测：对 `self` 节点 2 局 god 全链（ping→权重下发→stageJson 派发→回包
  →JSONL 行，Phase 0 列齐全）通过。

---

### §2026-09-19-nn-decision-instant（2026-09-19，nn 决策时点归一到语料口径：NNInput 末帧决策 + nn 入列分派白名单）

- **决定**：① `m1-eval` 分派白名单加 `nn`（`--weights-dir` 解析出**最新**权重文件后上传，`kind='rollout'`）
  ——上一轮条目「nn 走 --weights-dir 自动发现、无文件可上传 ⇒ 留本机池」的**理由已被自身证伪**（解析出的
  文件就是可上传的权重）。② `src/nn/policy-input.ts`（NNInput）的**决策时点**改为「tick 末决策、下一 tick 生效」。
- **背景（2026-09-19 用户要求「nn 分派后与本地一致」时实测挖出）**：nn 有**两套实现且从不互相对账**
  （god 有 `tests/sim/eval-game-parity.test.ts` 钉远程/本地同局，nn 侧无对应用例）。
  同一 (权重=ep96, stage 0, seed 1..6)、同 maxTicks/difficulty：
  节点引擎 `export-eval-game` 得 4601/3167/6623/2113/2606/5580；本机池（`runSimulation`→NNInput）
  **6/6 全不同**（首个动作分歧在 seed 1 的 tick 290）。
- **根因两层，都在 NNInput**：
  1. **观察时点**：`Simulation.tick()` 先 `frame++`、递减 freeze/emp/spawn/pickup 计时器、跑
     `updateSpawning()`，**之后**才读玩家输入（Simulation.ts:205-245）；而三个构建器都在自己
     `sim.tick()` **之前**观察（`export-rl-rollout.ts:642`、`export-nn-replays.ts:116`、
     `export-eval-game.ts:482`）⇒ mid-tick 决策看到的是策略训练时从未见过的状态。
  2. **相位**：NNInput 用 `frame % K === 0`，构建器用 `t % K === 0`（`world.frame` = 已完成 tick 数
     = 构建器的 `t`；末帧 `frame` 即在读输入时是 `t+1`）⇒ 决策 tick 整体错一格。
- **修法**：决策只在 `reset()`（tick 0，调用方都在 `loadStageData` 之后 reset）与 `endFrame()`
  （`world.frame % K === 0`、且状态仍为 `playing`）发生；`getMoveDirection()`/`isFiring()` 只读已提交动作，
  不再 mid-tick 前向。推理次数仍是 1/K；`thinkNow()` 保留「当前状态强制一次前向」的诊断语义
  （divergence-probe 用）。
- **影响面（必须知道）**：历史所有**本机** nn 评估读数（m1-eval 本机池、eval-course-ckpt 本机 worker、
  `export-dagger-labels`、`nn-trace`）都是在该错时点上评的 ⇒ 这些数字会变；**远端节点侧不变**
  （export-eval-game 本来就是对的），故此前「本机池 vs 分派批」的混跑读数本就不可配对。
- **验证（四腿一致，stage 0 seeds 1-3 = 4601/3167/6623 gameover/gameover/stage_clear）**：
  真集群分派（weights 上传 → `mode=eval` kind=rollout → self 节点，`provenance: node:self=3 远端 3 / 本地 0`）、
  本机池、Python 分派路径（localSlots=3 实跑）、节点引擎 CLI 直跑——四者逐局 ticks/kills/outcome 全等；
  in-process 对拍 5 局（stage 0 seeds 1-3、stage 5 seeds 1/7）逐 tick 动作序列零分歧。
- **守卫（本案的副作用）**：`src/nn/policy-input.ts` 在 codeHash 集内 ⇒ 改它会让全集群 stale（节点 hash
  memo 到 `/v1/update` 真 pull 才失效）。self/回环节点**纯重启**（共享工作区、禁 pull、不受脏工作区护栏
  限制）即收敛到本机 live hash（实测 `c78d48de`）；其余节点须 **commit + push → `--upgrade-nodes`**
  （`common.distribution.request_upgrade_guarded` 对脏工作区拒发，日志点名未提交的集内文件）。
- **回归守卫**：`tests/sim/eval-game-parity.test.ts` 新增 nn 分支对账（stage 0 seeds 1/2，maxTicks 3000，
  权重用 `tests/fixtures/student-golden.json` 的 params 落进临时目录的 `weights.json`）——已实测：旧
  `policy-input.ts` 下该用例**红**，修复后绿（≈0.3s）。
- **追记（2026-09-19 16:40，push 后真多节点复验）**：`908f7cf` 推到 `origin/goal-nn` 后集内脏集合清空
  （`{"dirty": []}`）⇒ 守卫放行远端升级：mac/a97 `restart-requested`、a95 首轮 `restart-failed` 但随即收敛，
  self 本就 current ⇒ **4/6 节点同本机 `c78d48de`**（a96 agent 不可达、gcs 拒重启，属用户已裁定的环境事实，不追 6/6）。
  12 局实跑（stage 0 seeds 1-12，`localSlots=0`）：**12/12 全落远端**（`provenance: node:mac=4, node:self=8`，
  7.5s），逐局 outcome/ticks/kills 与**本机池完全相等**（4601/3167/6623/2113/2606/5580/3535/3527/7183/2531/5875/2794），
  聚合也一致（`WIN RATE 33.3%`、`SCORE V7 suite=0.3621`）——跨两台不同机器验证，不再只是同机自证。

---

### §2026-09-19-eval-tier-channels（2026-09-19，B/C 层派发改为「每节点独立通道」：无阶段屏障、就绪即派单、失联重探、settled 满即断连）

**触发**：用户 2026-09-19 五条裁定（原话）：①「不要把分发权重和派发 eval 任务划分为串行的不同阶段！！！
一个节点权重分发成功后，立即！马上！right now！给它派发任务！！！不要等慢节点！」②「不要分什么 u0/u1/u2
阶段！！！一直持续不停派发，直到所有 eval 任务完成！」③「已经在正常工作的节点！！！就不要再 ping 它！
不要再给它分发同样的权重，一直派活就好了！」④「竞速后 settled 一满，直接关闭所有节点的连接！！！立即！
马上！right now！」⑤「失联的节点，每 20 秒 ping 一次，ping 通了就立即传权重派任务！」。两次追问收紧了细节：
「从 settled 满到 DONE 为什么还花 5 秒？能省掉吗？」（→ 收工只等写行的赢家）与「你这任务都没分出去呀」阶段
日志停在 13:17 的反面取证。

**实施（B/C 层 `trainer/batch_eval.BatchEvalRunner`）**：派发由「ping 全部节点 → 全部节点收权重 → 才开派」
三段串行 + 每单元重跑，改为**每节点一条通道**（`_run` 内 lane 状态机）：

- **lane**：`{ready, tripped, next_try, tries, strikes, given_up, c(槽位)}` + 归一化节点描述
  `{"id","url","key"}`（旧实现直接拿配置 dict 取 `nd["key"]` 会 KeyError —— 本轮实测踩过：整批 0 局）。
  `supervise(nd)` 线程：未就绪 → `bringup`（ping → `post_weights`）；`ready=True` 才算消费者；就绪后**只在**
  该节点槽位线程里领活（永不重复 ping/传权重 = 裁定③）。
- **无阶段屏障**（裁定①）：每个节点的通道各自就绪、各自开派；`local` 槽位不需要门/权重 ⇒ 与节点通道并行、
  立刻开工。慢节点再也拖不住整批。
- **失联重探**（裁定⑤）：`recoverPingSec`（缺省 20s）重探一次，ping 通 → 立即传权重 → 立即派单；日志逐次
  响亮（`node <id>: ping 失败/超时（3.20s）— 20s 后重探`）。**有界**：连续 `nodeRecoveryTries`（缺省 3）轮
  「恢复后仍 0 局成功」⇒ 判定节点是坏的（不是一时失联）而非无限等；任意一局结算即清零轮次（有进展即信任）。
- **settled 满即断连**（裁定④）：最后结算的 worker 置位 `all_done` 后立即 `common.distribution.abort_active_requests(scope)`
  —— 停发新请求 + **异步**（daemon 线程）关闭在飞连接。**作用域 = 线程 tag**（`batcheval:<iterId>`）：训练主循环
  里 rollout 与本层同进程并发，全局关连接会误伤别人的在飞请求。新单元开头 `clear_abort()`。
- **收工只等「写行的赢家」**（用户追问）：`writers` 计数（赢家在锁内自增、`record()` 落盘后自减），收工等它归零
  （≤1s 兜底，实测同秒）；线程 join 只给 0.25s 总预算（daemon 线程本就随进程退出）。慢节点/竞速副本的回包
  **一律不等**（那些行永不需要）——旧实现 join(5s×线程) 实测占 800 局墙钟 3%，更早还有 `close()` 阻塞主线程
  **81 秒**（占该批 32%）。
- **失败分类补洞**：主动断连/已结算任务的回包按「无关」丢弃（既非背压也非节点故障，否则会误熔断慢节点）；
  硬失败**每条都留痕**（原先只有「还会重排」的那条打日志 ⇒ 实测「真失败计数 gcs=1」却零原因可查）；竞速副本
  **不再消耗** `attempts` 配额（一局被 6 台各抢一次后一次真失败就会耗满配额而丢局）。

**单单元跨关（一次性评估，裁定②）**：`eval_course_once.build_course_units` 改为**每权重一个单元**、跨该权重的
全部关卡（`unit["pairs"]` = `[[stageId, seed], …]`，`unit["stageParams"][str(stageId)]` 带逐关
stageJson/lives/level/maxTicks/difficulty；B 层 `params_for` 逐字段回落 unit 级值）。ladder/corpora 的既有单元
（`stageId` × `seeds`）逐字不变。副作用修复：行元数据改按 **`(ckpt_sha16, stage, seed)`** 分键——原先
`meta[(stage, seed)]` 在多权重调用下被后一个权重覆盖，逐行 label 全错、`_row_id` 的 `wi * games` 也全错（多权重
产物实际不可用）。

**被否方案**：① 保留阶段结构只做并行（`ping_nodes_parallel`/`post_weights_parallel` 已有）——阶段**屏障**本身
才是病根，快节点仍要等慢节点；② 在 TS 侧实现同样的通道（`tools/sim/eval-course-ckpt.ts` 自带一套重试/探测）
——用户已裁定「Python 端有长期实战检验的机制，不要在 TS 重写一套」，本轮继续单一实现（TS 只写 spec/读行/打分）；
③ 无界重探失联节点——一个必坏节点会拖满整窗（一次性评估窗口缺省 86400s）；④ 收工 `join` 全部线程——实测 5s+，
且对结果毫无贡献。

**实测（800 局 × ladder-c20-lives1 × x20-rebirth it96 × seed0 418000，全远端 / 本地 0）**：
| 形态 | 墙钟 | 说明 |
|---|---|---|
| 旧（4 单元 × 3 阶段，17:34） | 297.0s | 全远端 |
| 旧（带事件追踪，17:42） | 653.2s | 慢节点兜底尾巴空转 170s |
| 新（首轮验证，18:41） | **268.3s** | 181s 跑完 800 局 + **86s 收工阻塞（已修）** |
| 新（断连非阻塞，18:48） | **166.8s** | 4.8 局/s；开跑时 3/6 节点失联，a95/a97 于 18:48:55 重探成功后立即投入 |
| 新（收工只等写行，18:58） | **174.0s** | `settled 满` → `DONE` **同秒**；`dup=20` |
| 新（与门禁并发，19:00） | **202.8s** | 本机槽位争用下的保守值 |
逐局对拍（对旧形态产物，三次）**0 差异**（800/800 行、passed 154/800、kills 7144）——本改动是纯调度，不改语义。

**配置旋钮（`policy` 段，均有缺省）**：`recoverPingSec`（20）· `nodeRecoveryTries`（3）· `noConsumerGraceSec`（180，
**只在整批从未有过任何消费者**时生效：无节点就绪过 + 本机槽位 0 ⇒ 有界响亮收摊而非等满窗）。

**已知局限（如实记录）**：阻塞在 `urlopen`（响应头都还没回来）的慢节点连接不在注册表里 ⇒ 关不到；那部分只能等
其自身超时（`taskTimeoutSec`）。`all_done` 已置位 + 新请求拒发 ⇒ 调用方不再依赖它们的结果。日志里的
「断连 0 条在飞连接」正是这个含义（此刻没有处于读体阶段的响应），不是没做事。

**守卫（`nn-training/tests/`）**：`test_batch_eval.py` +5（门判据纯函数 / 就绪节点只 ping 1 次 + 传权重 1 次 /
失联重探后可用 / 快节点不等慢节点 bring-up / settled 满即断连且不算节点故障）+ `test_dist_common_poll.py` +1
（`abort_active_requests` 不阻塞、置位后新请求按瞬停分类、别的作用域不受影响）+ `test_eval_course_once.py` +1
（每权重单单元跨关 + 多权重元数据分键）。python 门禁 1324 例全绿。

---

### §2026-09-19-node-fault-taxonomy（2026-09-19，A/B/C 三层共用瞬断判据 + 409 wver-not-cached 自愈：把「节点故障」与「可刷新条件/背压」分开）

**触发**：用户 2026-09-19 审计后指名修 A1+A2+A3（训练侧 rollout/eval 与一次性评估同源的三个洞）。
证据链（`tmp/x20-rebirth/training-loop.log`，08:00–10:36，235 个 rollout 轮 / 20 个 eval 轮）：

- **A1**：09:48:29 `weights[rollout] reuse wver=1a01aa045436… skip POST for ['self','mac','a97','gcs']`
  → 5 条 `HTTP 409 {"error":"wver not cached here"}` → `node a97: 3 consecutive failures —
  circuit-broken for this round`；该轮 `byNode={"self":11,"mac":8}`，**a97 的 7 个槽位整轮闲置**。
  而同一 wver 在 44 秒前（09:47:45）刚在 a97 上 POST 成功（`(purged)`）。
- **A3**：09:48:13 三条 `HTTP 502:`（cloudflared 隧道，非节点问题）同样记 streak → a97 熔断；
  实测分布：rollout 617×503（旧实现唯一豁免项）+ 9×502 + 5×409 + 1×10054；eval 层 153×503 +
  1×502 + 1×10054，**旧实现对这 155 次全部当节点故障**（3 次即熔断该节点整轮）。

**实施**：

1. **判据单源**：`common.distribution.is_transient_error(e)`（408/425/429/500/502/503/504、`DistError.transient`、
   文案含 busy、非 DistError 的 OSError/TimeoutError）成为唯一实现；`trainer/batch_eval.is_transient_error`
   退化为薄转发（保留名以兼容既有引用与单测）。A 层（`trainer/dispatch.py`）与 C 层（`trainer/eval_dispatch.py`）
   直调同一实现——旧实现只有 B 层有判据、A 层只豁免 503、C 层什么都不豁免。
2. **409 = 可刷新条件**（`common.distribution.refresh_weights`，A/C 两层共用）：失败时**清进程内 reuse 缓存**
   （`_WEIGHTS_PUSHED` 原先只在 ping/codeHash 门失效 ⇒ 脏缓存让 409 持续到熔断）+ **就地重发**该 wver；
   成功则不入 streak、不耗 attempt 配额，同一节点继续用。重发也失败才按真失败记。
   （节点侧根因是 per-kind 桶只留 KEEP=4 份且**所有客户端共享**——别的训练作业/本机 eval 上传/agent
   重启都能把文件挤掉，而客户端看不出来；修节点侧要动 `tools/agent/sampler-agent.ts`（codeHash SSOT
   ⇒ 全集群 stale + 需 push），故本轮只做客户端自保。）
3. **瞬断不计节点故障，但有上界**：新增 `soft_streaks`（`policy.nodeSoftFailStreak`，缺省 3×`nodeFailStreak`）。
   单次瞬时错误不熔断；**连续**软失败达到上界则停派该节点并单独措辞记日志（`连续 N 次瞬时失败（背压/瞬断，
   非节点故障）— 本轮停派`），与真故障的 `circuit-broken` 区分。理由：不给上界的话，隧道/集群整体脉停时
   会无限重排把整轮拖到窗口超时（旧行为是快速熔断，也有害，但至少不空转）。
4. **可观测**：背压/瞬断重排日志带上「瞬断/背压（不计节点故障）」；409 自愈单独一条
   （`wver not cached（409）—— 已就地重发权重（…）并清 reuse 缓存`）。

**被否方案**：① 只在 A 层补 503 之外的豁免（不共用判据）——B/C 层仍在误熔断，且三处判据必然漂移；
② 把 409 也算 transient 一扔了事——409 是**可修**的（重发即恢复），扔进背压队列会让同一节点持续 409、
   任务被重排到窗口耗尽，还丢掉「节点侧到底有没有那份权重」这个信号；③ 瞬时错误完全不设上界——
   整体脉停时整轮空转到 deadline（见 3）；④ 让 rollout 也改用一次性评估的专用 kind 隔离权重——
   rollout 的权重就是节点采样要用的那份，无法隔离，只能保证丢了能立刻补。

**实测（单测，非仅源码断言）**：A 层新 `tests/trainer/test_rollout_dispatch_resilience.py`（7 例）——502×3 后
4/4 局全结算（`dist.nodes={"a97":4}`、retried=3、无 `circuit-broken`）／真故障连续 3 次即停派（只取活 3 次）／
409 触发一次就地重发且节点继续跑完整轮／软失败上界停派；C 层新 `tests/trainer/test_eval_dispatch_resilience.py`（8 例）
——502×3 后 4/4 结算、409 自愈、真故障仍熔断；`test_dist_common_poll.py` +4（分类表、刷新语义与缓存清空、
单源守卫：全仓只有 common.distribution 一份实现、B 层必须是纯转发、A/C 层必须接线 409 分支）。
**两套行为测试都在旧代码上实测变红**（A 层：`missing=[全部 4 局]`；C 层：0/4 结算、`refreshed==[]`），
不是事后补的绿灯。nn-python-gate 1343 例全绿。

**已知局限**：客户端无法阻止别的客户端（或 agent 重启）挤掉权重，只能事后补；`soft_streak` 上界是启发式
（3×真故障阈值），不是测量结果；409 重发是整份权重上传（MB 级），高频 409 会吃带宽（实测一次/轮量级，可接受）。

---

### §2026-09-19-rollout-midround-recover（2026-09-19，A 层 rollout 中途重探真正跑起来 + 轮内回场：`rescan_nodes` 从「每轮 0 次 pass」到 5s 首探/20s 周期 + 已停派节点回场）

**触发**：用户 2026-09-19 指名修 A4（审计发现）。**证据（两条独立线索都指向 0 次执行）**：
① `tmp/x20-rebirth/training-loop.log` 2.5h / **235 个 rollout 轮**里 `rescan` 日志 **0 行**，而同期
节点排除 130+ 次（`ping failed`：a96 61 / a97 43 / a95 26）；② 机制上必然如此——旧实现
`sleep_sec = min(rescan_sec=120, …)` → `all_settled.wait(sleep_sec)` → 紧接
`if all_settled.is_set(): return`，而该 run **234 轮全部 <120s**（p50 7s，max 115s）⇒ 线程每轮都在
首个 sleep 里被结算事件唤醒并退出；且候选集用 `if nid in spawned_ids: continue` 过滤，**已熔断的
节点永远不是候选**（熔断即整轮出局，窗口 1800s）。

**实施（`trainer/queue_local.rescan_nodes` + `trainer/dispatch` 调用点）**：

- **首个 pass 提前**：`nodeRecoverFirstSec`（缺省 5s）后首探，之后每 `recoverPingSec`（缺省 20s，
  与 B/C 层同口径；旧的 `agentRescanSec` 仍可覆盖、显式 0 = 关闭）。防忙等地板从 0.5s 降到 0.05s
  ——0.5s 地板会让小值旋钮（测试/调频）名不副实。
- **候选 = 尚未孵化 ∪ 已停派**（`streaks ≥ nodeFailStreak` 或 `soft_streaks ≥ nodeSoftFailStreak`）；
  后者是新增的「回场」路径：清 reuse 缓存 → 强制重握手（`post_weights` 自带 cached 探针）→
  **重置失败计数** → 补孵 c_n 个采样线程。每节点每轮 `nodeRearmLimit`（缺省 3）次上界，
  用尽后告警一次并停手（防「永远失败的节点」无限起线程）。
- **ping 并行**（`common.distribution.ping_nodes_parallel`，与 B/C 层同款）：串行 3s/台会让一个 pass 卡十几秒。
- **两个旧 bug 顺带修**：① 漏传 `kind=wkind` ⇒ goal/intent 腿的中途上线节点把权重发进 rollout 桶，
  任务全 409（与 §2026-09-19-node-fault-taxonomy 的 A1 同一类陷阱）；② `nd` 漏带 `ping`
  ⇒ stageJson 任务在回场/中途上线节点上被能力握手拒掉（自定义关课程下等于白孵这些节点）。
- **调用点全关键字传参**：该调用有 20+ 实参，历史上第 19 个位置参数错位过一次（线程启动即抛、
  运行中上线的节点永不被发现）——位置传参是这类 bug 的温床。

**被否方案**：① 只把 `rescan_sec` 缺省从 120 改小——线程仍会在结算瞬间退出，「短波轮里永不扫描」
不变；② 用 `time.sleep` 代替 `all_settled.wait`（保证 pass 跑到）——会让 round done 滞后一个
cadence（2026-09-05 修过的老毛病复活）；③ 回场不做上界——节点持续失败时会无限补孵线程；
④ 回场沿用进程内权重缓存（跳过 POST）——节点刚重启/桶被挤时缓存是脏的，正是 A1/A2 的教训。

**契约（测试钉住，11 例）**：`tests/trainer/test_rollout_dispatch_resilience.py`
中途上线节点在轮内供样（旧实现 `{'self': 6}`，新实现 a97 拿到 ≥2 局）／熔断后轮内回场把剩余任务跑完
（旧实现 6 局全 missing，新实现 6/6）／真失败「熔断 + 有界回场」= 3×(`nodeFailStreak`)×(1+`nodeRearmLimit`)
= 12 次取活、回场日志恰好 3 条／`nodeRearmLimit=1` 时上界告警且共 6 次取活／halt 置位后 3s 内收工
（不等满 30s 窗口）。**A4 三条行为测试在旧代码上实测变红**。nn-python-gate ✓（1347 例）。

**已知局限**：回场会暂时叠加线程（旧线程可能还在收尾一局，新线程又孵），故为「有界多孵」而非
精确替换——自愈性影响可忽略（同一节点、多余槽位在下一轮自然收敛）；节点侧根因（per-kind 桶
KEEP=4 且全客户端共享）仍未修，回场只是客户端侧的自保（见 §2026-09-19-node-fault-taxonomy）。

---

### §2026-09-19-eval-gate-lanes（2026-09-19，C 层（训练干净评估）的门与收工形态：并行 ping + 逐条留痕 + POST 全败走本地 + 本机槽位先开工 + settled 满即断连）

**触发**：用户 2026-09-19 连续两条指令（「把 C 层收工空等 4–76s/轮榨掉：all_done 即断连 + 只等写行的赢家」、
「把 eval 层的病态分支与串行门一起修」），底稿是同日的 C 层审计（`tmp/x20-rebirth/training-loop.log`，
08:00–10:36 共 20 个 eval 轮）。

**证据（五个缺陷，均为一手日志）**：① **B1 收工空等**：末局结算 → `DONE` 的墙钟 = it10 42s / it15 47s /
it40 32s / it80 76s，而这些行在 `all_done` 置位前就已全部落盘——旧收工是
`t_.join(timeout=max(30, window + task_timeout))`，卡在 HTTP 里的线程要等请求自己结束；② **B2 门串行**：
逐节点 `node_ping(timeout=3s)`，墙钟 = Σ 每台延迟（两台超时即 ~7s），而门每轮重跑一次；③ **B4 静默丢节点**：
`if ping is None: continue` 零日志——节点被丢时既看不出是谁、也看不出为什么（`ping failed` 计数只能靠
别的账本反推）；④ **B5 病态分支**：`if not nodes_ok` 时无条件 `return`，本机槽位明明可用却整轮 0 局
（且旧写法的 `if not alive and …` 条件自相矛盾）；⑤ **B3 门即屏障**：权重 POST 全部返回后才孵化线程，
本机槽位干等（本地权重就是本机冻结快照，根本没有下发开销）。

**实施（`trainer/eval_dispatch.py`；常量 `EVAL_INFLIGHT_GRACE_SEC` 落 `biz/eval_local.py`）**：

- **B1**：收口**显式**成三段——① 等 `all_done`（或墙钟 `deadline`，或消费线程全退）；② 未满时给在飞局一个
  **有界**落账窗（`min(task_timeout, EVAL_INFLIGHT_GRACE_SEC=120)`，在飞清空即走）；③ 之后
  `abort_active_requests(req_scope)` 断连 + 拒发新请求，只等**正在写行的赢家**（`writers` 计数，1s 兜底）
  并把线程 join 预算压到 0.25s。`writers` 在 `seen.add` 时 +1、`record()` 落盘后 -1。
- **B2**：门改用 `common.distribution.ping_nodes_parallel`（保序，== 最慢一台）。
- **B4**：`ping is None` 逐条 `[eval] node <id>: ping 失败/超时（并行探测，预算 Ns） — 本轮不参与`。
- **B5**：`alive` 非空但 POST 全败 ⇒ 本机可用则 **local-only**（响亮记一行），不可用才跳过；
  `alive` 为空时不再重复打「POST 失败」误导行。门/权重段整体移到闭包之后（B3 的前提）。
- **B3**：本机槽位在**门之前**孵化并启动（`_spawn_tracked`），门/权重只影响节点侧。
- **顺带（收工的护栏）**：`live_workers` 计数（孵化即 +1、线程退出 -1）——「任务全被 drop 且无在飞」时
  旧形态只能空等整个窗口（60/1500s）；现在全退即收工，并在日志里注明「消费线程已全退」。

**被否方案**：① 只加一个 `all_done.wait(…)` 超时——收工只是变慢而非**立即**，且窗口到期时仍会把在飞的
有效局一起砍掉；② 用 `join(timeout=2s)` 代替断连——线程仍卡在 socket 读上（进程内连接数按节点并发累积）；
③ 门/权重段整体前移到快照之前——`nodes_ok` 必须先于 `streaks`/日志，前移等于把闭包拆散；改为「本机先开工 +
门后移」；④ 本机槽位在门失败时也照旧 `return`（旧行为）——用户点名要「POST 全败走本地」。

**契约（测试钉住，新增 7 例）**：`tests/trainer/test_eval_dispatch_resilience.py`
并行门（3 台 × 0.3s 实测 <0.7s；串行基线实测 0.906s）／ping 失败逐条留痕（含节点 id）／
POST 全败 + 本机可用 ⇒ 2/2 局全由 `local` 结算且日志为 `— local-only eval this round`／
本机也不可用时仍响亮跳过／本机首局早于权重门完成（`post_delay=1.0s`）／
settled 满（4/4）不等慢节点（慢节点 fetch 睡 3s，整轮实测 <2s）／窗口到期不砍在飞局（有界宽限）。
**其中 5 例（B1/B2/B3/B4/B5）在旧代码上实测变红**（`git show HEAD:…` 换回旧实现跑同一套测试：5 failed /
10 passed；旧实现必须在 `--maxfail=99` 下一次拿全，因为 pyproject 的 addopts 带 `-x`）。

**已知局限**：① `clear_abort()` 是**全局**清账（同进程并发的另一轮 eval/baseline 的收工态会被清）——
与 B 层 `batch_eval` 同款语义，重叠窗口只在 baseline 与 A-eval 同迭代并发时出现，后果是少量 dup 回包
（丢弃、不双计）；② 阻塞在 `urlopen`（响应头都未回）的连接不在断连注册表里，只能等其自身超时
（`all_done` 已置位，结果本就被丢弃）；③ 本机槽位在门失败时立即开闸（`release_local_gate_if_starved`）
⇒ 本机局可能与训练主循环的资源窗重叠（与「无可用节点」分支同语义）。

---

### §2026-09-19-eval-weights-kind（2026-09-19，训练干净评估的权重 kind 独立成 'eval'——不再与训练 rollout 共用节点权重桶）

**触发**：用户 2026-09-19（「给训练评估独立 kind（我定名 eval），顺带一次现场验证」）。来源是同日审计的
**B6** 项：`trainer/eval_dispatch.py` 的权重下发与局请求都走 `kind="rollout"`，与训练 rollout 的 churn 共用节点
同一个权重桶。

**根因（节点侧分桶语义，已核实代码）**：节点按 `(kind, sha)` 分桶缓存（`sampler-agent.ts::weightsByKindSha`）：
内存桶**每 kind 上限 64**（`WEIGHT_BUCKETS_PER_KIND`）、落盘文件**每 kind 保留最新 4 份**
（`workdir-cleanup.ts::WEIGHT_FILES_KEEP`，在飞桶引用的文件豁免），而 `/v1/task` **只查内存桶**
（`weightsOf`，不回查磁盘）。⇒ eval 与训练 rollout 同 kind 时，eval 那份与训练每轮的 churn 共用同一组
计数（64 / 4），任一侧轮换都可能把对方挤掉；被挤掉后节点答 409「wver not cached here」，客户端只能靠
409 自愈重发兜（A1）。

**决定**：`EVAL_WEIGHTS_KIND = "eval"`（`trainer/eval_dispatch.py` 单源常量），**三处同源**——权重 POST 的
`x-kind`、局请求的 `?kind=`、409 自愈重发的 `kind`。协议侧 kind 是**不透明字符串** ⇒ 旧节点无需任何改动
（现场实测 5/5 台未升级节点直接接受并正常出局），也不触 codeHash（`nn-training/**` 不在 SSOT 内）。

**配套（同一坑的另一面）**：进程内下发账本 `common.distribution._WEIGHTS_PUSHED` 由**键 = wver** 改为
**键 = (kind, wver)**（`note_weights_pushed` / `weights_already_pushed` / `partition_weights_nodes` /
`refresh_weights` 同改；缺省 `kind="rollout"` ⇒ 既有调用方行为逐字不变）。理由：同一个权重文件（同一 sha）
会被两条腿使用（干净评估评的就是刚训练出的那份 θ）——账本不带 kind 时，先跑那条腿的 note 会让另一条腿
被判成 reuse 而**跳过 POST** ⇒ 该节点对另一条腿整轮 409（脏缓存，与 A1 同类陷阱、方向相反）。
A 层调用点同步接线：`trainer/dispatch.py`（`kind=wkind`）、`trainer/queue_local.py`（`kind=wkind`）。

**顺带修（现场探针实测踩到）**：`common.distribution.ping_nodes_parallel` 只读 `authKey`，而 `post_weights_parallel`
两种都认（`key` / `authKey`）⇒ 把归一化配置（`{id,url,key}`，eval_dispatch / batch_eval 用的形态）喂进来会
静默 401、整批节点判「ping 失败」（探针第一版 6/6 台全灭，第二版才对）。已统一键名兼容。

**现场验证（真实集群 2026-09-19 21:19，`tmp/b6probe/run2.log`）**：x20-rebirth `it96`（sha `232158d9…`）
× 6 台 enabled 节点 —— ① 并行门 6 台 2.58s（gcs 超时，其余 5 台 evalSupport / stageJsonSupport /
bun 1.4.2 / codeHash 全过）；② `kind='eval'` 下发 **5/5 台 ok，0.20s**（self `purged`、其余 `kept`）；
③ 桶隔离实测 `eval=True / rollout=False`（self / mac / a95）——两条腿的桶确实分开；④ 以 `kind='eval'`
取一局：**HTTP 200，1.2s**，`wver=232158d9…` 对账一致。

**被否方案**：① 继续共用 'rollout'、只靠 409 自愈兜——把可预防的故障做成常态，还掩盖节点侧真实丢失；
② 用新 **mode** 而非 kind 区分——节点早已按 kind 分桶（v3.7），新增 mode 要动 `sampler-agent.ts`（在
codeHash SSOT 内 ⇒ 需 push + 集群重启），而 kind 是现成的**零升级**通道；③ 账本保持 wver 单键、只在 eval
侧「发前 forget 节点」——治不了另半边（rollout 腿复用 eval 的账）；④ 一次性工具链
（`tools/sim/eval-course-ckpt.ts` / `trainer/batch_eval.py`，kind 走 `'rollout'`/`'none'`）**本轮不动**：
它是独立命名空间（iterId 自带 `evalcourse-`），且迭代节奏与训练循环无关。

**契约（测试钉住，新增 3 例 + 补 1 例断言）**：`tests/common/test_dist_weights.py::test_push_cache_is_keyed_by_kind`
（同 sha 的 eval 不得被 rollout 的账判成 reuse；缺省 kind 行为不变；`forget_weights_node` 两条腿一起清）／
`tests/trainer/test_eval_dispatch_resilience.py::test_eval_leg_uses_its_own_weights_kind`（POST 与请求同 kind）＋
`test_wver_409_reposts_weights_and_keeps_node` 补断言（重发也走 `EVAL_WEIGHTS_KIND`）＋
`test_eval_dispatch_kind_is_single_sourced`（源码守卫：该文件不得残留 `kind="rollout"` 字面量）／
`tests/common/test_dist_common_poll.py::test_ping_nodes_parallel_accepts_key_and_authkey`。
**其中 3 例在旧实现上实测变红**（`git show HEAD:` 换回旧实现跑同一套：`AttributeError: module
'trainer.eval_dispatch' has no attribute 'EVAL_WEIGHTS_KIND'` ×2 + 键参数 `TypeError` ×1）。

**已知局限（未修，如实记）**：① 本改动只消除「两条腿互相驱逐」；**节点重启清空内存桶**后该 kind 仍会 409
（`weightsOf` 不回查磁盘）——那是节点侧根因，要动 `sampler-agent.ts`（codeHash SSOT ⇒ 需 push + 集群重启）；
② 节点上会多出一份 kind 目录（`weights-eval-*`，每 kind 4 份 ≈ 1.5MB/台）——换来两条腿的桶与日志都可分；
③ `biz/bc_eval.py` 仍是 `kind="rollout"`（BC 每 epoch 评估）——同类站点，但属另一条腿、且改动会连带其
请求侧，未并入本轮。

---

### §2026-09-19-node-weights-disk-fallback（2026-09-19，节点侧权重查找在内存桶未命中时回查磁盘——根治「agent 重启后对盘上已有的权重答 409」）

**触发**：用户 2026-09-19「让节点侧的权重查找在内存桶未命中时回查磁盘，根治重启后的 409」。承接
`§2026-09-19-eval-weights-kind` 的已知局限 ①（kind 拆桶只消除**两条腿互相驱逐**，重启仍会 409）。

**根因（已核实代码）**：`/v1/task` 只查内存桶（`sampler-agent.ts::weightsOf` → `weightsByKindSha`）。
agent 一重启，内存桶就空了，而权重文件**仍在 `WORK_DIR`**（boot 收敛只按 kind 删到最新 `KEEP=4` 份）
⇒ 节点对**盘上就有的**权重答 409「wver not cached here」，客户端只能靠 409 自愈重发兜（每节点每次重启
白传一份；在 A1 之前还会把该节点**当故障熔断整轮**）。

**决定（`tools/agent/sampler-agent.ts`）**：
- `weightsOf(kind, wver)`：内存命中 → 原路；未命中 → **磁盘回查** `readWeightsFile`，命中即**回填桶**
  （后续任务零额外开销）并按 `evictWeightBucket` 做同规驱逐。
- `readWeightsFile`：文件名只有 **16 hex 前缀**，**不足以判定内容** ⇒ 回查时**按字节重算 sha256 全量
  比对**，不符即视为未命中（坏/被截断的文件留给 sweep 收拾）。`iterId` 只在 POST 时记账（无消费方），
  回查来的置空。
- `weightFileBase(kind, sha)` 提为**单一来源**：POST 落盘、磁盘回查、retention 正则三处必须同名
  （名字一旦漂移，回查文件会被 boot/切换时的清扫当垃圾删掉）。`weightsKeyOk` 守门（kind 直接进文件名 ⇒
  防路径穿越；sha 必须全量 64 hex）。
- `/v1/weights/cached` 探针同样**磁盘感知**（`weightsCachedInBucket(...) || weightsOf(...) !== null`）：
  否则重启后探针答 false，客户端会重传一份**盘上已有**的权重。
- `latestWeightsOfKind(kind)`（intent/goal 评估的「最新桶」语义：`policy=intent-exec|goal` 的 409 前置检查 +
  runGame 的 `--intent-weights/--goal-weights`）：内存桶按插入序取最后一个；**桶空则回查磁盘**取 mtime 最新的
  一份（逐候选按字节重算 sha256，并要求 sha 前 16 hex 与文件名一致，改名/损坏的跳过；命中即回填桶）。
  这是另一类重启 409：intent-exec / goal 评估会整轮答「intent weights not cached」。

**代价与影响（必须知道）**：本文件**在 codeHash SSOT 内**（`tools/agent/codehash-files.txt`）⇒
codeHash `c78d48de…` → **`355f0738…`**，**必须 push + 节点升级/重启才生效**。升级窗口内未升级节点会被
门排除（可用节点数变少，属预期，不会污染数据）。`freeze:check` 不受影响（不触 God-AI/仿真签名）。

**被否方案**：① 回查只信文件名（16 hex 前缀）——前缀碰撞/坏文件会被放行，故障从「409」变成「局跑错
权重」，更糟；② boot 时把盘上全部权重文件预载进内存——要逐文件哈希、启动变慢，且把「最新 KEEP 份」
当权威；懒惰按需回查更小、语义相同；③ 客户端侧继续只靠 409 自愈——把可预防的故障做成常态，重启后每
节点每轮白传一份；④ 探针直接答 `true` 不校验内容——把「缓存」变成谎言。

**契约（测试钉住，`tests/dist-agent.test.ts` 新增 4 例）**：`readWeightsFile` 内容不符 / 前缀碰撞 /
缺文件 / 路径穿越与短 sha 一律未命中；`weightsOf` 未命中回查磁盘、命中后**文件消失也仍命中**（证明回填）；
`weightFileBase` 与 retention 正则 `WEIGHT_RE` 同域（5 个 kind 全覆盖）；`latestWeightsOfKind` 桶空时取盘上
mtime 最新的一份（不串 kind）、**最新那份是改名坏文件时跳过它取旧的**、回填后文件删掉仍返回。
旧实现上该文件 **1 fail + 1 error**（`Export named 'readWeightsFile' not found`）；变异体（删掉内容校验那行
`sha.slice(0, 16) !== c.prefix`）**只让「坏文件跳过」那条断言变红**——证明它守住的正是「文件名 16 hex 后缀
不可信」这个性质，而不是顺手写绿的。

**现场实测 A/B（`self` 节点，同一权重 `it96` sha `232158d9…`，同一探针 `tmp/restart-probe.py`；
证据 `tmp/restart-probe/{213330-before,213405-after}.json` + 两份 .log）**：
- **BEFORE（HEAD 代码，codeHash `c78d48de…`）**：① 重启前取局 seed900 → **200**；② `/v1/restart` accepted
  → 新进程 uptime=0s；③ **不重传** → 探针 `eval=False`、取局 seed901 → **409 `{"error":"wver not cached
  here"}`** ← 缺陷在真实节点上复现（而 `weights-eval-232158d94975e6a5.json` 379KB 全程躺在盘上）。
- **AFTER（本次代码，codeHash `355f0738…`）**：重启（等过 30s grace 窗口后发出，`waited=2.0s`）→ 新进程
  codeHash=`355f0738…`；**不重传** → 探针 `eval=True`（探针也已磁盘感知）、取局 seed951 → **200**
  （`outcome=gameover ticks=1483`）；节点日志出现
  `weights[eval] rehydrated 232158d94975… from disk (in-memory bucket was empty — agent restarted)`。
- **注意**：本次 A/B 跑在 `self`（本机 agent 直接执行工作区 TS）⇒ 验证的是**代码路径**；远端 5 台仍是
  `c78d48de…`，需 push + 升级后才具备同样行为（本地工作区 hash 已是 `355f0738…`，未升级节点会被门判 stale）。

**已知局限**：① 盘上只留最近 `KEEP=4` 份/kind（更早的被 sweep 删）⇒ 更早的 sha 仍 409（客户端重传，
这是正确行为）；② `latestWeightsOfKind`（intent/goal 评估的「最新桶」语义）仍只查内存——同类站点，未并入
②（**已并入本轮**）`latestWeightsOfKind` 同样磁盘回查，但它的「最新」只能按 **mtime 近似**（POST 命中 kept 不重写文件时 mtime 偏旧；与内存桶插入序语义等价、但有此边界），且「最新」是**跨客户端共享**的语义（别的训练流 POST 的 intent/goal 权重也会成为最新——与改动前一致）；③ 回查是请求路径上的同步 IO（`readFileSync` + sha256）——每个 `(kind, sha)` 每进程只付一次
（命中即回填），首次命中的那一局多几毫秒；④ 未做重启预载，故「重启后第一局」付出这次哈希。

---

### §2026-09-19-node-memory-restart-blindspots（2026-09-19，依赖节点内存态的三处重启盲区：取包丢失 404 判据 / `/v1/update` 假收敛 / 升级去重冷却窗）

**触发**：用户 2026-09-19「系统排查其它依赖节点内存态的地方（结果缓存、inflight 表）是否也有重启后行为
盲区」，随后裁定按 F1 → F3 → F2 修。

**审计（只读，判据 = 进程内可变状态重启后消失，而**是否有人据此做过判断**）**：
节点侧逐个过：`weightsByKindSha`（已覆盖，见 §node-weights-disk-fallback）/ `resultCache` / `inflight` /
`failedTasks`（**F1**）/ 计数器（`gamesDoneTotal/ByIter`、`cacheHits/Evicted`、`rejectedCount`、`activeWorkers`、
`lastError`）→ 只喂 `/v1/status`，面板的贡献度算的是**客户端写的** `dist-agent-meta.jsonl`，live 计数只显示、
无跨轮 delta 运算 ⇒ **无盲区**；`persistPool` 子进程 → 父进程退出即关掉它们的 stdin 管道 ⇒
`export-rl-rollout.ts` 的 `stdin.on('end') → process.exit(0)` 自灭，boot 的 `sweepWorkdir()` 另清孤儿
`game-*`/陈旧 pid；`gameSeq` → 目录名带 pid，重启不碰撞；`codeHashMemo/gitShortMemo` → **F2**；
`persistFailStreak`/`updating`/`restartPending` → 更宽松的闩，无消费方。
客户端跨轮、按节点为键的内存态：`_WEIGHTS_PUSHED`（已由 409 自愈 + 节点磁盘回查覆盖）/
`_RESTART_SEEN` + TS 落盘 memo（**F3**）/ `_ACTIVE`·`_ABORTED_TAGS`（进程内、按轮）/ `DEDUP_STREAK`（日志告警
计数）。`/v1/ping` **没有**权重字段 ⇒ 客户端从不信节点内存来判权重。

**F1（客户端，`common.distribution` + A/C 层）——取包丢失 404 不许当节点故障**：
`resultCache/failedTasks/inflight` 都是节点进程内状态，agent 一重启即空；轮询 `/v1/result` 得到 404
（文案明写 `expired/purged/restart`）。旧实现在 A 层按确定性失败记 streak（3 条即 `circuit-broken for this
round`）并在 C 层按 attempt 打光即 `dropped`（**丢局**）——与 §node-fault-taxonomy 里 409 的错误同族、方向相反。
- 新增 `common.distribution.TASK_LOST_MARKER` + `is_task_lost_error(e)`：判据 = **状态 404 ∧ 文案带标记**（裸 404 =
  路径写错等客户端 bug，必须继续响亮失败，绝不静默成无限回队）。与 `is_transient_error` **刻意分开**
  （处置不同：一个回队重跑、一个背压退避），但两层都按「不计节点故障、不耗 attempt 配额」处理。
- `forget_weights_node(nid, kind=None) -> int`：摘某节点账本（缺省全 kind；给 kind 只摘那条腿）。404 ⇒ 立刻
  摘该节点这条腿的 reuse 账本——重启同时也意味着它的权重桶可能空了（升级后的节点会靠磁盘回查零重传）。
- 可达性（精确）：async 只在 `abandon_event`（仅 fanout 竞速副本；副本失败有独立分支静默丢弃）或
  `DIST_TASK_ASYNC=1` 运维模式；面板 `smoke.ts` 把 404 当「继续轮询」⇒ 重启节点表现为 30s 朦胧超时（诊断噪声）。

**F2（节点侧，`tools/agent/sampler-agent.ts`）——`/v1/update` 不得让节点「报新代码、跑旧代码」**：
旧实现在 pull 成功后 `codeHashMemo.value = null` / `gitShortMemo.value = null`，而 `/v1/ping` 报的正是
`memoizedCodeHash()` ⇒ pull 过但**没重启**的节点会以**新 hash** 通过 codeHash 门
（`common.codehash.check_code_hash`）、静默跑启动时那份代码——正是该门要拦的东西的反向漏网。
- 决定：memo 的**生命周期 = 本进程**，永不因 pull 失效；pull 只留一行响亮日志（新代码重启后生效）。抽
  `applyPullResult(r)`（导出，供单测钉住不变量），HTTP 分支只调它。要换 hash 只有 `/v1/restart`（可带 pullBranch）。
- 顺带：`/v1/restart` 分支在 `process.exit(0)` 前显式 `killPersistPool()`——池靠 stdin EOF 自灭，但**忙** worker
  要跑完当前那局才回到事件循环 ⇒ 旧代码会顶着旧代码继续算一段、把没人消费的 `game-*` 留在盘上。

**F3（`common.distribution` + CLI/TS memo）——升级去重从「永久」改成「冷却窗」**：
旧 `_RESTART_SEEN` 命中即永久 dedup；pull 失败 / 环境不支持远端升级的节点带着**同一个** codeHash 回来 ⇒
该节点再也收不到升级指令（训练循环里直到训练机有新提交；TS 工具那条腿还把 memo 落盘
`tmp/node-upgrade-memo.json`，跨调用继续压制）。
- `RESTART_DEDUP_COOLDOWN_SEC = 600`（env `NN_RESTART_DEDUP_COOLDOWN_S` 可覆盖，0 = 关闭去重）；
  `_RESTART_SEEN[nid] = (pingHash, expectedHash, at)`；窗内 dedup、**窗过期 ⇒ 允许再发一次并重置时钟**
  （防连环杀 §2026-09-01 不破）。
- memo 的时刻要**进判据**：`seed_restart_state` 接受可选 `atSec`（缺省 = 现在 ⇒ 旧调用方语义逐字不变）；
  CLI spec 新增可选 `cooldown_sec` / `seen[].atSec`；TS 侧 `latestSeenEntries` 把 memo 值（ISO 时刻）换算成
  `atSec` 一并送过去（**判据仍只在 common.distribution**，TS 只送时刻）。`memoAtSec` 先判纯数字再试 ISO——实测
  `Date.parse('1758300000')` 会给一个毫不相干的日期（2001-05-01），静默把新鲜 memo 变成「一小时前」。
- A 层 dedup 的 WARN 文案补上冷却窗秒数（运维知道它会自愈，不必手删 memo）。

**证据**：
- F1 两例行为测试在旧层上实测变红：A 层 `circuit-broken for this round`；C 层 `dropped=2 / games=0`；新实现
  A 层 `byNode={"a97":2}`、C 层 2/2 结算，且 `forget_weights_node` 被调用、`refreshed == []`（404 不走 409 路径）。
- F3 行为 A/B（`seed` 一条 1 小时前的 memo）：旧 `(False, 'dedup')` → 新 `(True, 'restart-requested')`。
- F2 守卫 A/B（HEAD vs 工作区）：`无 memo 置空 false→true`、`restart 前收池 false→true`、`导出 applyPullResult false→true`。
- 门禁：`nn-python-gate` ✓（ruff/mypy + pytest）· 根 `bun run check` ✓ · `bun run build` ✓ · `freeze:check` ✓。

**代价与影响**：`tools/agent/sampler-agent.ts` **在 codeHash SSOT 内** ⇒ F2 需 **push + 节点升级/重启**才生效；
F1/F3 是 `nn-training/**`（不在 SSOT）⇒ 无需 push。另：F2 改动期间工作区对 SSOT 变脏 ⇒ 从本仓跑工具会把远端
判 stale/拒发升级（既有护栏语义），提交后消失；两个 scan 用例顺手钉死「与工作区脏不脏无关」
（`dirty_hash_files → []`），否则改 `tools/agent/**` 就会把它们弄红（实测）。

**被否方案**：① F1 把 404 并入 `is_transient_error`——措辞与处置都不同，且会让「裸 404 客户端 bug」也变
静默回队；② F1 只豁免 streak 但照旧耗 attempt——C 层 attempt 打光即 `dropped`，等于照旧丢局；③ F2 让
`/v1/update` 顺带自重启——把「拉代码」这个可逆操作变成不可逆的杀进程，且 `test-dist-ops --pull` 的语义会变；
④ F3 把去重彻底删掉——2026-09-01 重启循环事故会回来；⑤ F3 只在 TS 侧按 memo 时间过滤——判据会一分为二。

**已知局限**：① F3 冷却窗是**时间**判据，窗内仍不重发（连续 3 轮 dedup 的 WARN 已在 A 层，TS 工具那条腿只有
日志行 + 面板 `versionOk=false`）；② F1 只覆盖 async 取包路径（同步路径没有 `/v1/result`，重启表现为连接被
重置 = 瞬断，已豁免）；③ F2 不做运行中进程的自我重启（要重启请 `/v1/restart`，这条刻意保留人工/协调器触发）。

---

---

### §2026-09-20-publish-lineage-filter（2026-09-20，用户报障：云机领到 ppo 任务后一直报错）

**症状（用户贴的云机日志）**：worker 领到 job 后逐份失败，刷屏三类错误：

```
job 2e2dabb810bf9299 REJECTED: D14 course_fp 不匹配：job=abbf8045102c… shard=e6c69a46167c… — skip (not retried)
job 991b9e70a3e1efed FAILED: RuntimeError: CUDA error: uncorrectable ECC error（硬件，非本次）
job 8d2ff3ab54e2b72b: 代码已变更：本进程加载 f4e2e4041c95… != job 要求 6224d4b41404… ⇒ 退出码 86 重启
```

**取证（`tmp/<课>/remote-jobs/<job>/payload.tar.xz` 逐 shard 读 manifest）**：`c6-chip` it16 那份
payload 里**混着两个血缘**——550 份里 21 份的 `course_fp` 是 `e6c69a46…`（课程文件编辑前的旧版本），
其余是 `abbf80451…`（= 当时的 job/课程指纹）。云端 `worker.py` 对**每一份** shard 判 D14
（`d14_corpus_match`），一份不合就整份 job 拒收 ⇒ hub 侧永远等不到结果、worker 反复领同一份死活。

**根因 = 发布端漏了血缘过滤**：`hub_client.iter_shard_dirs` 只按 `it{it}` 目录枚举（同名去重），
而**对账端**（`worker/resume._scan_shards` 的 `course_fp` 过滤）与**云端**（逐 shard 拒收）都在判血缘
——同一个目录三种口径。`it{it}` 是**累积**目录：课程文件被编辑过（改语料身份语义）/ 换过 runId 时，
里面会同时躺着新旧两代 shard，于是「打进 payload 的集合」⊃「云端会接受的集合」。

**定案**：

1. **判据只有一份**：`d14_corpus_match` 从 `remote/worker.py` 搬到 **`common/protocol.py`**
   （`worker.py` 只做名字转发，既有 import/调用面/测试一字不改）。发布端与云端**同函数** ⇒
   「打包集 ≡ 云端接受集」成为结构事实，而不是两处约定的巧合。
2. **发布端过滤**：`iter_shard_dirs` / `iter_bc_shard_dirs` 新增 `course_fp=` / `corpus_fp=`
   （仅关键字参数，缺省空串 = 旧行为逐字节不变），逐 shard 用同一条判据挑；剔除的**响亮日志**
   （`D14: 剔除 N 个异血缘 shard …` + 每份一行），manifest 不可读的一律不收（宁可少一份，
   也不让云端整份退回）。PPO 与 BC 同规（BC 语料同样带 `course_fp`，同一条链同一处坑）。
3. **落位侧重算同参**：`verify_and_land` / `verify_and_land_bc` 用 manifest 自带的
   `course_fp`/`corpus_fp` 走**同一次过滤**再算 `data_fp`（发布集 == 重算集 == 云接受集；
   三者只要有一处口径不同，data_fp 校验就会把好结果判成「云训了别的语料」）。
4. **调用方顺序**：`loop_steps._remote_ppo` 里「算血缘（`course_fp`/`corpus_fp`）」**提到**
   「扫 shard」之前——扫描要用它们过滤（原来顺序相反，正是漏过滤的温床）。

**备选与否决**：

- **云端放宽（把拒收降级为「跳过该 shard 继续训」）**——否：那等于让「跨课程语料混训」静默发生
  （D14 熔断的全部意义就是不许），且每份 payload 里混进来源不明的语料，结果无法归因到任何课程。
- **云端多轮重试同一份 job**——否：payload 是**不可变**的（内容哈希进了 `payload_sha256`），
  重试只是把同一个必然失败再烧一遍租约；病根在发布端。
- **发布端过滤 + 云端仍逐 shard 判**——采纳：云端那道是**协议层不可绕**的守卫（防篡改/防旧 hub），
  发布端这道是**不让坏包产生**。两道都在，且共用同一个判据函数。
- **让 `it{it}` 目录物理隔离两代课程（每代一个目录）**——否：`it` 目录名是 `data_fp`/resume/
  账本的公共契约（改名 = 全线血缘破裂）；过滤是局部且可逆的修复。
- **顺带清掉盘上那份已在队的坏 job**——否：不删任何历史产物（非破坏纪律）；它属于未开课课程，
  新派发闸已不再把它发给任何 worker，重开该课时训练侧的下一次发布也会按 §381 作废更早迭代的 pending。

**gate**：nn python 全量（ruff + mypy + **1834 passed**）绿；新增回归
`test_iter_shard_dirs_drops_foreign_lineage` / `test_iter_bc_shard_dirs_drops_foreign_lineage` /
`test_d14_predicate_is_single_implementation`（首个用例同时断言「不过滤时会打进 3 份」= 修复前形状）。

---

### §2026-09-20-hub-dispatch-gate-and-stale-adoption（2026-09-20，同一故障的第二/第三层根因）

**为什么还有两层**：D14 那条修的是「坏包被造出来」；用户贴的日志里还有两个独立症状——
**worker 领到的是 11 门课的陈旧 job**（x20-floor 6.8h、x20-powered 15.2h、c6-chip 157.8h…），
且**盘上今天新加的课程闸对它无效**。

**取证**：

- `netstat` + `tmp/training-start/registry.json`：监听 :8787 的 hub = **PID 20860，今早 08:04 起的进程**
  （新闸是之后落的盘）。`tmp/*/training-enabled.txt` 全盘只有 `x20-steady` 一个（10:38 开课）。
  ⇒ 在跑的 hub 还把 20 门历史课留在自己的课程表里，继续把它们残留的 pending job 派给真 GPU worker。
- 真盘只读探针（新代码）：`discover()` 只登记 `x20-steady` 并派发它那份新 job，20 个历史课目录一个不碰。

**定案**：

1. **派发闸 `_HubQueue._serves_course`**（发现模式）：课程目录必须仍带 `training-enabled.txt`，
   否则 `claim_next` **当拍**跳过（告警每课一次，队列/账本一个字不动 = 停课仍是非破坏的）。
   发现时判过还要在派发时再判，因为课程表是**发现那一刻**建的，而 `remote-jobs/` 里的 pending job
   不会自己消失——没有这道闸，任何在旧表/旧代码里登记过的课程都能把陈旧 job 继续喂给云机。
2. **控制台接管旧码进程**（`server.ts::reconcileWatch` + `core/reload.ts::runningStaleCode` +
   账本新字段 `RegistryEntry.startedAt`）：`watch()` 以**当下**指纹为基线，而 watch 表住内存——
   **控制台一重启就丢**，重启后的对账把在跑进程重新基线化成「就绪」，「这个进程早于最后一次改码」
   从此永久不可见。现在启动对账先判 `runningStaleCode(spec, startedAt)`（哨兵 mtime > 启动时刻
   +2s 容差；无记录 = 旧条目 ⇒ 按旧码处理），是旧码就**先 restart 再 watch**；每个 spawn 点
   （selfNode / hubServer / trainer / localWorker / 监督重启 / 冒烟）都写 `startedAt`。
   **不含 cloudflared**：第三方二进制跑的不是我们的代码，而重启它的代价是**隧道 URL 变化**
   （云机手上那个 URL 立刻作废、在跑 job 无法回传）——零收益高代价，单独豁免。

**备选与否决**：

- **只在控制台 UI 提示「hub 可能是旧码，请手动重启」**——否：这正是今天发生的形态（「hub-server
  已在运行」= 幂等成功），而「旧码」是不可见状态；把不可见交给操作员记着 = 下次照旧。
- **hub 侧自行热重载代码**——否：python 进程热换模块语义不清（已 import 的模块/闭包/线程），
  而仓库既有的契约就是**控制台监督重启**（reload.ts），这里只是补上「重启控制台后仍成立」。
- **判据用已存在但未接线的 `lastMonitorChange()`（全局触点）**——否：它是**全局**时刻（任何组件
  spawn 都会刷新），跨组件互相掩盖；`startedAt` 是每进程一份的精确值，且它本身就是证据。
- **把「无 startedAt」也算作未知而不重启**——否：那正好放过今天这件事（旧条目就是问题所在）；
  代价是**一次**接管重启，之后账本自带启动时刻，稳态零误报。
- **重启 cloudflared 也纳入旧码接管**——否（见上：URL 作废）。
- **顺手停掉/清掉那 11 份陈旧 pending job**——否：非破坏纪律（停课/历史产物一个不删）；闸挡住
  派发就够了，重启该课时 `cancel_stale_jobs`（§381）自会作废更早迭代的 pending。

**gate**：dashboard **760 pass / 0 fail**（新增 `supervisor-stale-code.test.ts` 8 例：判据边界 +
接线门禁——含「每个 spawn 点都写 startedAt」「cloudflared 必须豁免」「restart 早于 watch」）；
`tsc --noEmit` + oxlint 0 warning；根 `bun run check` 绿；nn python 全量
（ruff + mypy + 1834 passed，含新 `test_stopped_course_stops_being_dispatched`）绿。

---

---

### §2026-09-20-body-transfer-stall-guard（2026-09-20，用户报障：云机 claim 第二个 job 后几分钟无动静、无日志）

**背景**：云机领到 `it2` 的 PPO job（`a4b2e1e2d438c28a`）后卡在 payload 下载——
日志从 `claim ... downloading payload` 到 5 分钟后的 socket 超时**一行都没有**（用户原话：
「几分钟一直没有动静，也没有 log 打出」）。取证：`cloudflared` 日志同期每 5 分钟一条
`lookup region1.v2.argotunnel.com: i/o timeout`（DNS 劣化窗口，隧道只有 1 条 ha-connection），
**小 POST（心跳/轮询）照常、大 body 卡死**；hub 侧 `/payload` 的访问行属于高频静默规则 ⇒
两端日志同时沉默。这不是「网络抖动」一种病，是**两侧都没有停滞判据**：

1. worker `download_payload` 只有一把 `timeout=300` 的**整读**：停滞时静默等满 5 分钟，
   而 socket 超时抛出的 `TimeoutError()` **没有正文**（`_get_with_retry` 只把 `repr(e)` 写进
   日志）⇒ 连「为什么失败」都写不出来。下载过程本身**零进度输出**（分不清「在下」与「死了」）。
2. hub `wfile.write()` **没有发送超时**：对端半开（隧道/代理侧掉了、本机 TCP 还挂着）时
   永久阻塞，那个 handler 线程永久卡在写里——客户端永远拿不到 payload，而 hub 日志一个字没有。

**决定**：传输层加**有界 + 有名字 + 有进度**三件套（数字都在源码注释里，改它们要连本文一起改）：

| 位置 | 判据 | 行为 |
|---|---|---|
| `remote/worker.py::_read_body` | 空闲 45s（`BODY_IDLE_TIMEOUT_SEC`）无新字节 | 抛**有正文**的 `TimeoutError`：`body 停滞：45s 内没有新字节（已收 N bytes / 共 M）` |
| 同上 | 总预算 300s（`BODY_TOTAL_TIMEOUT_SEC`） | 治「永远在滴水」（每个读都有字节、但总也读不完） |
| `download_payload/code/ts_code/blob` | 进度回调（≥5s 一行） | `job X: payload 下载中 3.20 MB / 4.85 MB (66%) 用时 12s（270 KB/s）` |
| `hub/server.py::_bytes` | 发送超时 60s（`SEND_TIMEOUT_SEC`）+ 256KB 分片 | 停滞即断并打印 `已发 N/M bytes`；≥256KB 的 body 完成时打一行（可对账速率） |

**关键不变量**：缺省路径（不给 `idle_timeout`/`progress`）**逐字节不变**——`_request` 只在
下载路径上改走分块读，`poll_job`/`post_result` 等小请求行为不动。

**备选与否决**：

- **只把 `timeout` 由 300 调小（如 60）**——否：仍然只会在**整读**上炸一次，中间零输出；
  而且分不清「链路慢但活」与「链路死了」（前者本来该让它跑完）。
- **只在 worker 侧重试/加长租约**——否：治不了「不知道发生了什么」；重试前的 5 分钟静默仍在。
- **把停滞做成静默重试（不打日志）**——否：这次事故的**全部**损失就是「静默」；
  响亮一行（带字节数与原因）比安静重试值钱得多。
- **hub 侧改成流式读盘（避免 4.8MB 进内存）**——本次不做：现有行为是 `read_bytes()`，
  改动面（`record_payload_sent` 的字节口径、Content-Length 来源）大于收益；
  分片**写**已经解掉「永久阻塞」这个真问题。
- **顺手把 `/payload` 从高频静默规则里拿掉**——否：多 worker 下会刷爆 hub 日志；
  改成「大 body 完成/停滞各一行」（有信息量、无噪声）。

**同窗口的 hub 停服 = 人工操作（用户 2026-09-20 确认是手动关的）**：这也解释了取证里那个
「疑点」——`hub-server.out` 停在 11:34:19、账本条目 `hubServers['']` 于 11:34:36 被清空、
无"意外退出"标记：`stopComponent` 杀进程后本来就是 `clearAnyComponent`（条目没了 ⇒
exit-watchdog 没有可标记的对象），控制台由此显示 `stopped`。**不是崩溃**，本次改动与它无关。

**但它留下一条真教训**：组件级决策（谁在何时停/重启了什么）目前**只打控制台 stdout**、不落
文件——所以从盘上的证据（组件日志 + 账本）**无法**区分「人工停的」与「自己死的」，
排查会往「谁杀的」方向空转（本次就绕了这一圈）。下次同类「集群突然静默」的报障，**先问
一句是不是手动停的**，再翻日志；要让机器自己回答，得把组件级决策也落盘。

**gate**：nn python 全量 **1842 passed**（ruff + mypy 绿，含新 `tests/remote/test_body_transfer_guard.py`
8 例：停滞有名/进度可查/预算生效/停滞即响亮重试，以及真 TCP socket 的
「读端不读 ⇒ hub ≤发送超时断开并打印已发字节数」）。

---

---

### §2026-09-20-wire-slow-reroll（2026-09-20，用户报障：云机传输长时间卡在 6–9 KB/s；评审 plan/minimize-payload.plan.md 时的实测）

**背景**：上一节（body 停滞判据）让「卡住」变得可见之后，现场读数暴露出**真正的病**：

| 时刻 | 端点 | 字节 | 耗时 | 速率 |
|------|------|------|------|------|
| 10:41:35→10:43:04 | payload | 2,012,020 | 88.6 s | 22.7 KB/s |
| 11:25:01→11:25:06 | payload | 4,848,536 | 4.9 s | 990 KB/s |
| 12:49:28→12:49:32 | payload | 3,454,884 | 3.9 s | 885 KB/s |
| 12:49:58→12:51:30 | **code** | 1,433,893 | 106 s | **13.5 KB/s** |
| 12:51:30→12:51:42 | **blob（opt_init）** | —（无进度行 ⇒ <5 s） | — | ≥120 KB/s |
| 12:59:29→13:04:51 | payload | 3,486,200 | 321.8 s | 首连接 **6–9 KB/s** 烧完 300 s 预算；**重试换连接后 354 KB/s** |

12:49 那两行是**同机、同 hub、相邻 3 秒**的请求；12:59 那次「重试」本质就是一次**意外重抽**，
只是由总预算在 300 s 后触发（321.8 s 里约 280 s 白等）。`urllib` 每个请求新建连接
（`net_http.urlopen` → `OpenerDirector.open`，无 keep-alive 池）⇒ 速率由**这条连接**的
路由质量决定，双峰 44×（13 KB/s ↔ 990 KB/s）。

**决定**：把「换一条连接」做成**一等机制**（而不是继续优化平均字节数）——
**先重抽，再瘦身**（`nn-training/remote/worker.py`；阈值只此一处实现）：

| 判据 | 值 | 理由 |
|---|---|---|
| 坏签阈值 | `max(WIRE_MIN_RATE=80KB/s, 本会话最好速率/4)`（`_reroll_decision` 纯函数） | 相对判据：云机、本机、不同出口各自定标；只在「明显偏离」时动手 |
| 触发条件 | 实测速率 < 阈值 **且** 按此速率**预计剩余 > 20 s** | 快跑完了不值得折腾 |
| 判据时机 | **只在首块判一次**（`probed` 一次性） | 每次重抽浪费 ≤ 一块（256 KB）⇒ **不可能退化成「再整份重传一遍」** |
| 重抽次数 | ≤ `WIRE_REROLL_MAX=3`，**不退避**（重抽的价值就在快） | |
| 最后一次尝试 | **永不可重抽** | 6 KB/s 的坏签真实存在；重抽是赌，不能把赌注全压在赌上 ⇒ 慢链路不会变成「永远下不完」 |
| 适用范围 | **只给幂等 GET**（payload/code/ts_code/blob）；POST result 永不重抽 | 产物上行不可重放，只走既有退避重试 |
| 传输账 | 每 job 一行 `wire payload=… code=cache-hit … reroll=1(wasted 0.25MB) 合计=…`（`_wire_flush`） | 逐条进度行看不出全局；**零字节命中也要进账**（否则读数失真）；push 模式在 `worker_server` 的 finally flush；未 flush 的 job 封顶 4 个 |

**备选与否决**：

- **先做瘦身（`omit`/`Have` 协商，plan §4.1/M3）**——本次不做：实测慢腿是**连接**，
  瘦身把 1.37 MB 变 0.5 MB 在 13 KB/s 下仍是 37 s，而重抽把它变成 ~1 s（重抽成本 ≈ 建连）。
  协商机制仍留在 plan 里（M2/M3），但优先级降到「重抽之后」。
- **把「出口限速」当环境事实（plan §1.4 原话）**——否：同机 3 秒后的 blob GET 有 ≥120 KB/s，
  限速解释不了 13.5 KB/s；那是单连接抽签。
- **发现问题就整份重下（无限重抽）**——否：坏签下会永远下不完；上限 3 次 + 末次禁止重抽。
- **重抽也走指数退避**——否：重抽的价值就是**快**；退避只用于「链路真的坏了」的瞬态失败。
- **把「同 sha 传两遍」当噪声**（本次同时查明的 code.zip 重复下载）——不当噪声：
  引导 `notebook_boot` 已解到 `/tmp/worker-code`，而 worker 按 `work_dir/code_cache/<sha>` 判命中
  （缺省 `/tmp/remote-worker`）⇒ 冷缓存重下**同一份 1,433,893 字节**。交接方案见
  `plan/minimize-payload.plan.md` M0（零协议改动，本次**未实现**，只记在 plan 里）。

**顺带修掉的 e2e flake（残留根）**：§97 的 `weights_push_cache_reset()` 只治「同进程顺序跑」，
治不了**在途线程**——前一个用例的收尾 push 可能在下一个用例 reset **之后**才记账，而全仓库
哑权重内容都是 `{"stub": true}` ⇒ `wver`（文件指纹）相同 ⇒ 被判 `kept / skip POST` ⇒
`test_it_stream_smoke` 的 I3 断言假红（xdist 下随机）。修法：哑权重内容带**每用例唯一**标记
（`{"stub": true, "case": <tmp 名>}`）——只有**键不同**才与线程时序无关；reset 保留作双保险。**gate**：nn python 全量 **1859 passed**（ruff + mypy 绿；新增 `tests/remote/test_wire_reroll.py` 17 例：判据/相对阈值/上限/末次不重抽/浪费有界/账行形状/产物不重抽）。
签入前与 §108（continuous 报告真源）合并复跑：**1863 passed in 34.65s**（ruff/mypy 绿）。

**收尾（同日）**：本条的覆盖范围只到 worker 侧四段 GET；引导期两段（code.zip / task-pack）与账的
聚合后续补齐 —— 见 §2026-09-20-boot-wire-guard。

---

### §2026-09-20-boot-wire-guard（2026-09-20，收尾 §2026-09-20-wire-slow-reroll：引导期两个大 body 也在同一次连接抽签里，却跑在 code.zip 之前）

**缺口**：上一节的护栏住在 `remote/worker.py` —— 而引导期有**两个大 body 幂等 GET 跑在
code.zip 之前**（那时 `remote.worker` 不存在，因为 code.zip 正是被下载的那个东西）：hub `/code`
（code.zip；实测最坏 1.43 MB / 106 s / **13.5 KB/s**）与离线盘的 `task-pack`（自己文档里就写着
「几 MB～几十 MB」）。两处都是 `opener.open(req, timeout=…).read()` 整读：**没有进度行、没有停滞
判据、没有墙钟预算、没有重抽** ⇒ 坏签下 106 s 一行日志都不多；几十 MB 的包在 10 KB/s 下就是
85 分钟零输出（这正是 §104「静默」事故的形状）。

**决定**：护栏做成**引导期**的一份，住 `remote/tailscale_boot.py::fetch_guarded`：
分块读 256 KB + 进度行 + 停滞 45 s（`BOOT_IDLE_TIMEOUT_SEC`）+ 调用方给的墙钟预算 +
**首块判一次**的低速重抽（`max(80KB/s, 本会话最好速率/4)`、预计剩余 >20 s、≤3 次、**末次必硬传**）；
`HTTPError` 原样上抛（401/404 是**确定性的答案**，不是传输抖动，由调用方按状态码处置）。
接线：`notebook_boot._pull`（code.zip，预算 300 s）与 `offline_boot.fetch_task_pack`（预算 = 既有
`PACK_TIMEOUT`）。成功即落一行与 worker 同族形状的账：
`wire: code.zip 1.37MB/106.0s(13KB/s) attempts=1 rerolls=0`（一个解析器吃两类行）。

**为什么住 `tailscale_boot`（而不是新开 `remote/boot_wire.py`、也不是 `net_http.py`）**：三个
notebook（训练 cell / 连接体检 / 离线盘）的 GitHub raw 拉取清单**都已含** `tailscale_boot.py` ——
与既有 `resolve_hub_url` 同一条「单源一份，两边不会漂」的理由；新开文件要同时改三份 notebook 的
清单，而 notebook 是**要重发**的交付物；`net_http.py` 在 code.zip 里，引导期够不到。

**与 worker 侧的关系 = 孪生实现**（阈值同值、「首块判一次」同纪律、末次不重抽同保证）。不能抽
共享件：引导期能 import 的只有它自己与 `tailscale_boot`。**改一边要同步另一边**；两侧单测各自钉住
同一组数字（`tests/remote/test_wire_reroll.py` · `tests/remote/test_boot_wire_guard.py`）。

**同一批的另两个口子**：

- **`wire` 账只有原文、没有聚合** ⇒ `nn-training/tools/wire_report.py`（三类行：worker 每 job
  摘要 / 引导期摘要 / hub 发送完成行 → 逐段 p50/p90 **秒** · p50/worst **速率** · bad% · reroll · 命中）。
  ★ **速率只报 p50 + worst**：坏签是**低尾**，报「速率 p90」量到的是好签那一端（会把 321.8 s 的
  坏签读成「一切正常」）；秒数相反——坏签就是高尾，p90 才有意义。这是 plan §7.2「报 p50/p90，
  不报均值」的可复算落点。
- **ts_code 缓存命中不进账**（code/blob 都记了，只漏这一处）⇒ `_ensure_ts_code` 命中即
  `_wire_hit(jid, "ts_code")`。

**备选与否决**：

- **把护栏也复制进 cell 的内联回退**——否：那是「GitHub raw 拉不到时的最小 pull 路径」；往 cell 里
  复刻 80 行与「cell 只留 CFG / 凭据 / 保活」的既有口径正面冲突。代价写明在 plan §4.0.1，真疼再议。
- **引导期只加进度行、不做重抽**——否：进度行解决「看不见」，但 106 s 的坏签仍要付；重抽成本
  ≈建连、收益≈100 s，两件事的性价比不在一个量级。
- **判据单源化（`worker.py` 反过来 import `tailscale_boot`）**——否：方向反了（worker 是产品、
  `tailscale_boot` 是引导脚手架），且把两个已发布、各有测试的实现绑成一个发布单元。
- **给 `tailscale_boot` 改名（它现在不止 tailscale）**——否：改名要动三份 notebook 的 raw 清单与
  缓存文件名（`/tmp/battle-boot/tailscale_boot.py`），收益只是名字好听。
- **把 `tools/remote_wire_scan.py` 当作已有的复核手段**——否（事实纠正）：**该文件不在仓里**
  （`git ls-files` 只有 `test_wire_cf_tunnel.py` / `test_wire_reroll.py`）⇒ plan §1.2 的体积表
  无法就地复现；已在 plan §6/§7.3/§9 标注，替代口径 = worker 的 `result=` 字节数 + 协议层用例。

**gate**：nn python 全量绿（ruff + mypy **303 files** + pytest `tests/` & `e2e/`，门禁 **37s**）；
新增 `tests/remote/test_boot_wire_guard.py` 17 例 + `tests/remote/test_wire_report.py` 11 例（用例数 与 `ts_code` 命中
那条改动一并在改后全量中确认）。`tools/wire_report.py` 对现场原文的实跑输出已核对：
`job:payload` p50 3.9 s / p90 **321.8 s**、worst 11 KB/s、bad% 50%、reroll 1。

---

---

### §2026-09-22-offline-bundle-autoready（2026-09-22，离线课开课自动出包 + 随时可导 + 行内操作 + 状态列修正）

承接 §2026-09-22-course-error-isolation-loud 的离线链路收口（用户三条指令叠加）：
①「离线课程开课后自动生成任务包，kaggle 配好接离线任务后经 hub 下载执行」；②「开课后
也不应锁定任务包不给导出，应支持随时导出」；③「首页任务包区域去掉、导出/导入放课程行
操作列；iter/本轮/在等什么/队列 列未正确显示离线课程状态，要修正」「总览离线课不应是
「it1 推进中」」。

**落地**：
- **随时导出（python）**：`trainer/run_rl.py` 的 `--export-bundle` 分支**不取 per-course 单实例锁**
  （导出=只读快照：打 zip 不推进账本/不落新权重）；`loop_steps._remote_ppo` 的导出分支同步
  **跳过 commit-journal attach**（否则并行导出会给调度器在飞集写一条永远等不到的幽灵 job，
  与 `register=export_path is None` 同一门）。共享 trainer 服务中也能导出/重导。
- **开课自动导出（dashboard）**：`openCourse` 离线开课成功即 `launchTaskBundleExport`
  （异步起进程、回执 note 带状态与日志路径；`BCITY_NO_AUTO_TASK_BUNDLE` 测试逃生阀）。
  `exportGuard` 删除「run_rl 锁被占」拒绝（保留 weights 存在 + busy 互斥）。
- **hub 分发**：`GET /offline/task-pack?course=` 已然在（`hub_server.py`），zip 落盘即原子
  （`bundle.export_bundle` tmp+replace）——Kaggle/Colab 离线 worker 探到 hub 即自动拉取执行。
- **UI 改版**：首页「任务包」面板下线（删 `TaskBundlePanel.tsx`）；导出/下载/导入下沉到
  `CourseMatrix` 每行「操作」列（新 `BundleRowActions.tsx`，仅离线课行渲染；导出=postAction
  `exportTaskBundle` + `/api/taskBundleInfo` 轮询自动亮「下载」；导入=`uploadDeliverZip`）。
- **离线课状态列修正（任务包+回传维度；执行模型不变，本地照常派发）**：
  `matrix` 离线行 iter 列读 `offlineLastIter`（云机回传最新 it，非本地「下一轮」指针）、
  本轮列=「云机 itN」、在等什么=「云机运行中 · 已回传 N 轮」、队列列为「只收回传」；
  总览 pill 离线课一律「回传中」非「推进中」（`coursePills.offline`，确定性事实暂停/收官/
  中止优先级不动）；`ParallelOverviewView` 新字段 `offline: string[]`（来自 hub queue）。

**否决的备选**：
- 直扩调度器 `except BaseException`——否（§2026-09-22-course-error-isolation-loud 已拒）。
- 导出继续锁互斥、让操作员先停课再导——否：用户要求随时可导；锁语义从「同课两写者护栏」
  收窄为「训练写者独占」，导出按只读快照放行。

---

### §2026-09-22-goalnn-transfer-scheduling-pull（2026-09-22，传输∥PPO 的优先级调度面：P1/P1.5/P2 落地）

- **背景**：多课程并行下网络传输耗时 ≈ rollout/PPO，串行 `claim → 下载 → PPO → 回传 → 轮询`
  把 GPU 饿死在传输上。plan `transfer-scheduling.plan.md`（同日两轮评审 R1/R2）给出解法的
  完整语义；本条目只记**已落地部分**里「后来者极容易重新做错」的几条决定与它们的否决面。
- **落地范围（"绿"的判据看这些名字，不看行号）**：`remote/worker.py::acquire_job`
  （= `peek_jobs` → `request_priority` → `claim_job` 取活三件套）、`peek_jobs` / `request_priority`
  / `claim_job` / `job_started` / `job_ready` / `abandon_job` / `job_status` / `start_cancel_watcher`；
  `hub/server.py` 的 `GET /jobs/peek` 与 `POST /jobs/{priority|claim|start|ready|abandon}`、
  `_JobStore.claim_outcome/_claim_locked`、`_claimed/_computing/_ready/_epoch/_backup_authorized`、
  `scheduling_facts/priority_for/start_job/set_ready/abandon_job`；`common/protocol.py` 的
  `job_priority`（§1.4 优先级表纯函数）与 `JobCancelledError`。
  门禁 = `nn-training/tests/hub/test_priority_schedule.py`（17 例：纯函数五分支、两把时钟、备份租约、
  abandon 零 reclaim、highest 唯一性闸、peek 无副作用、403 丢弃、取活三件套、取消环）。
- **否决与否决理由（这几条是本条目的存在理由）**：
  ① **`mode="backup"` 不是「pop 掉原租约」**（评审第二轮 R2-3 推翻第一版）：pop 掉会让原 worker
    硬死之后**无租约可过期 ⇒ 毒包熔断失明**，job 立刻回池 ⇒ 第三/第四份可自由领取，且 push 腿
    「hub 持租约防同一份活两处跑」的自保失效。改用「逐 job 的 `_backup_authorized` 标记 + 
    `result_token_ok` 对该 job 放行」——只放行**回传**，租约与 `_claimed` 一字不动。
    `tests/hub/test_priority_schedule.py::test_backup_claim_does_not_poison_or_reclaim` 就是那个失明的探针。
  ② **删 race 判定 ≠ 删机制**：`claim` 的无租约分支（原 `race=True`）换名为 `mode="backup"` 保留
    ——它是「多卡空转防护」的唯一实现面；删掉就等于「空闲的卡只能空转」。
  ③ **`highest` 的唯一性闸在 claim 的同一临界区**（不是「问询即授予」）：N 个 worker 同拍问询必然
    都看到 highest（问询是纯读），唯一的闸门是 `_claim_locked` 里的 `_claimed` + `expected_epoch`；
    一个 job 只能有一个「承诺在跑」的人。漏掉它 ⇒ 行为退化成「无排序的同 job 硬抢」= race 换名字。
  ④ **`epoch` 只在 claim 一处校验**（`/jobs/{id}/start` 不校，R2-C4）：两处各自校验 = 第二个事实源。
    且 epoch 不匹配**不是错误**（是「有人比我快」的正常信号）：回 `demoted`、不得转成
    `ProtocolError`、不得触发 `report_job_failure`。
  ⑤ **`ready` 判在 `computing` 之前**（同 job 上 ready 就是 computing 的后一阶段）：读成中档会丢掉
    「算完待回传 = 只降优先级、别人尽管开备份」这个 §1.3.2 信号。
  ⑥ **掉队阈值只认 `computing_at`**（`/jobs/{id}/start` 打点 = PPO 真启动），**不认 claim**：拿 claim
    起算会把「下载慢」误判成「算得慢」⇒ 多开备份把本来就慢的链路压得更死（两把时钟在观测行上也分得出来）。
  ⑦ **取消只认 `landed`**（结果已落盘）且必须是**独立异常** `JobCancelledError`：落进 `ProtocolError` ⇒
    `report_job_failure`（把合法放弃报成确定性失败 ⇒ 训练停腿）、落进 `RetryableError` ⇒ 把别人已赢下的
    活 release 回池。取消点 = `ppo_update` 的 **epoch 边界**（复用 `on_epoch_done`，实测延迟写
    `cancel_latency_s`；**不**在 chunk 内层加回调——用户拍板不值得为 15s→1s 动内层结构）。
  ⑧ **`abandon` = release 租约 + 清可见性 + 零 reclaim**：只清可见性不清租约 ⇒ job 在
    `CLAIM_TTL_SEC=300` 内被挡在池外、过期后 `_reclaims+1` ⇒ 三度达阈被冻成毒包（合法放弃读成「认领后零回传」）。
  ⑨ **`peek` 无副作用**（`claim` 才是认领）：不动 `_cursor`（只读轮转序），「先看一眼」不得移走别人的轮次。
  ⑩ **登记表 `note_worker` 必须换源保留**（R2-2）：它是 `active_worker_count()`（避让链唯一输入）的
    唯一写入点，原住在 `/jobs/next` 里。新面（peek/priority）接手，且 `hub_scope` 照旧上报——否则
    「超时回落队首改为推送其它 worker」（2026-09-18 用户口径）会**静默消失**，而纯函数单测测不出「调用点为 0」。
- **未做（明确入口，别当成已交付）**：**P0**（控制面旁路 + bulk 单通道的传输 QoS）、**P0.5**（先量
  `T_in/T_out/T_ppo` 与 GPU 空转占比的基线）、**P3**（退役 `/jobs/next` + race 判定 + `poll_job`，
  含 **push 腿 R1-7** 与 **控制台同批改造 R2-1**）。本批**只换 pull 线的取活面**：`/jobs/next`、
  `poll_job`、race 判定原样保留继续可用（`tests/test_race_broadcast.py` 仍绿），故
  2026-09-17 的 race broadcast 条目当时**尚未**被 supersede（**后话 2026-10-01**：P3 已落地，supersede 见
  ▼ §2026-09-22-goalnn-race-retired-priority-only；用例继任 = `nn-training/tests/hub/test_priority_schedule.py`）。
  P3 落地时已按 plan §8【R2-10c】完成 supersede。
- **违反后果**：把 backup 改回 pop 租约 ⇒ 熔断失明 + 多份自由领取（无报错，只有冻结阈值悄悄失效）；
  把 highest 闸去掉 ⇒ 多卡同抢一份（看着像「机群更快」，实际白烧 GPU）；把 `ready` 判在 computing 之后
  ⇒ 备份保险消失；让取消落进 ProtocolError ⇒ 训练停腿且现场看着像「worker 确定性失败」。

---

---

### 2026-09-22-goalnn-bulk-single-channel — bulk 单通道 / 让路预算 / 软持有预取（plan/transfer-scheduling P0+P2）

**背景**：§2026-09-22-goalnn-transfer-scheduling-pull 只换了 pull 线的取活面；本条落地「传输那半场」
（`docs/nn/remote-transport.md` §29）：三条流分层（P0 控制面 / P1 关键 bulk / P2 预取），让 GPU 不再被传输饿死。

**决定（后来者极容易做错，故入册）**

① **bulk 单通道是硬不变量**（`remote/bulk_sched.py::BulkScheduler.slot`）：`post_result` 与任何下载
**不得同时在途**。看起来「两条一起传更快」，实测是链路双侧静默（§104 现场）＋控制环读不回；且 POST 大
body **没有安全 Range**，并发只会互相拖慢。**唯一的槽位入口**，不要在别处再加一个「临时并行」旁路。

② **让路预算有界，且上界要同时看两个**（`BULK_YIELD_BUDGET_SEC=5s`）：worker 侧
`BODY_IDLE_TIMEOUT_SEC=45s`（分块读的空闲判停）与 hub 侧 `SEND_TIMEOUT_SEC=60s`（分片写超时）。
只按 45s 写会不会更安全？——不，**撞上 60s 那一侧同样被判停滞**（写超时 ⇒ hub 断流 ⇒ worker 看到
的是「瞬时失败」）。常量化 + 用例钉住两个不等式。

③ **P1 不可抢断、P2 必须可弃**：P1（`post_result`、开算前关键下载）一旦开传就等它传完——抢断 = 整份白传，
浪费的是最贵的产物；P2（预取）相反，被高优/控制面挤到就 `BulkPreemptError` **丢半截**（payload 幂等 +
sha 校验，重下即可）。把两者合成一条「可中断的队列」是最省事也最错的写法。

④ **预取只走 `download_payload` 一条路**（`remote/prefetch.py` 的填充器只调它）：omit 协商
（minimize-payload §4.1）落在那一个函数里，预取落地后自动继承；在预取路径另写「整包 GET」= 把已瘦身的
部分又吹回去，而且**不会报错**（只是白付带宽）。同理：预取**不复制字节**，落内容寻址 `blob_cache`。

⑤ **预取失败不是失败**：`BulkPreemptError` / 404 / 瞬时 / sha 不符 / 预算不足 —— 一律就地丢弃、记一行，
**绝不**转 `ProtocolError` / `report_job_failure`。预取是提前量，不是任务；把网络抖动报成节点故障会让
「谁坏了」的判断彻底失真（一次误报一个 worker 被摘牌，比少赚一次命中贵得多）。

⑥ **`prefetch/` 必须在 `prune_job_dirs` 豁免名单里**：`blob_cache` 漏过一次（2026-09-17），现象是
「缓存永远未命中」而看起来像协议没生效。新增任何内容寻址/暂存目录，**同一步**加进名单。

⑦ **阶段账（P0.5）先于收益结论**：`T_in / T_out / T_ppo / other` 是判 P2 盈亏的唯一依据。
机制可以落地，但「预取值不值」的结论**必须**等实机阶段表（`tools/wire_report.py`）——本批只落了仪器，
预取可用 `--prefetch-depth 0` 关掉。写方/读方格式一致性有用例钉住（防阶段表**静默变空**被读成「没数据」）。

**违反后果**

- 去掉单通道（或加第二条旁路）⇒ 传输互相拖慢 + 控制环分钟级（现场像「hub 卡死」）。
- 让路预算写大（比如 30s）⇒ 自己触发 45s 空闲判停/60s 写超时 ⇒ 每次让路换来一次整份重传。
- 把 P2 的抢占搬给 P1 ⇒ 结果回传被中途打断，白传整份产物。
- 预取绕开 `download_payload` ⇒ 白付带宽且**无任何报错**。
- 预取失败上报 ⇒ 一次网络抖动摘掉一个健康 worker（毒包熔断被误触发）。
- `prefetch/` 漏进 prune 名单 ⇒ 预取永远不命中，现象与「协议没生效」不可区分。

**未随本批落地（明确入口）**：P0.5 的**实机数字**（需真机会话）与 **P3 竞速退役**（`/jobs/next` /
race 判定 / `poll_job` / `--race` / `/admin/race` + 控制台同批改造 + push 腿 R1-7）。P3 落地时按
plan §8【R2-10c】写 supersede §2026-09-17，并**保留** `claim(mode="backup")` 机制（删判定不删机制）。

---

---

### §2026-09-22-goalnn-race-retired-priority-only（2026-09-22，落地 `plan/transfer-scheduling.plan.md` P3：竞速广播**判定**退役，取活只剩「peek → priority → claim」一条路；push 腿同表 + 备份副本）

**supersede §2026-09-17-goalnn-race-broadcast**（以及它在 `dashboard/src/**` 的落地物）。该条目的
**机制**被本条目取代：不再有「最新 job 广播给每个 worker、先回先胜」的判定，也不再需要
`race_decision` / `race_mode` / `--race` / `/admin/race` / `hub_scope`。**保留**的是它当年解决掉的
真实问题（多 worker 无排序地抢同一批 job）的替代解，以及两样与判定无关的机制：

- **`claim(mode="backup")` 机制保留**（R1-1）——删的是**判定**，不是**机制**。备份副本仍无租约、
  不进 `_stale_holders`、不产 `_reclaims`、回传经 `_backup_authorized` 放行（403 单列丢弃）。
- **worker 登记表保留**（R2-2）——`WORKER_SEEN_WINDOW_SEC`（原 `RACE_WORKER_WINDOW_SEC`）窗口与
  `note_worker` 仍在，只是换源到新面（peek/priority）；避让链 `active_worker_count()` →
  `may_avoid_stale_holder()` 是 2026-09-18 用户口径的唯一实现，**输入不能断**（有端到端用例，
  因为纯函数用例测不出「调用点为 0」）。

**为什么必须 supersede 而不是并存**：竞速判定与「highest 唯一性闸 + 1 主 + N 备份上限」是
**互斥**的两套语义——前者靠「无排序地重复烧卡」换延迟，后者靠「有排序地授权重复」换延迟。
并存时两张调度器会同时生效：`highest` 的 epoch 闸会被判成「别处在做 ⇒ 全体 highest ⇒ 多卡同抢」，
1 主 + N 备份的上限也随之失效。所以这是一次**协议面一次性切换**（R1-9）：不给旧 worker 兼容层，
`/jobs/next` 已删 ⇒ 旧 worker 拿到 404，**响亮**而不是静默错跑。回退粒度 = 按 PR revert；
**revert 时必须保留 `mode="backup"`**，否则等于连备份能力一起回退。

**落地物**：`common/protocol.py`（删 `RACE_MODE_*` / `race_decision` / `parse_hub_scope` /
`HUB_SCOPE_HEADER`；`RACE_WORKER_WINDOW_SEC` → `WORKER_SEEN_WINDOW_SEC`）· `hub/server.py`
（删 `race_mode/race_active/set_race_mode/race_state/clear_workers`、`/admin/race`、`--race`、
`/jobs/next` 与 `claim_next`/`claim(race=)` 的 race 分支）· `remote/worker.py`（`poll_job` 整函数删除，
取活只剩 `acquire_job`）· `remote/push_dispatch.py`（同一张优先级表 + 1 主 + N 备份 +
`hub.start_job` 打 `computing_at` + `_cancel_others` landed 取消帧）· `dashboard/src/**`（去
`--race` / `RaceMode` / `raceActive`；注释里也不留退役面名）· `tests/helpers/hub_poll.py`（新面拼回
旧同形，10 个登录点机械替换）· `tests/helpers/push_worker.py` + `tests/conftest.py`（共享假 worker：
跨测试文件 import 夹具会撞 ruff `F811`）。

**回归（常驻闸）**：`tests/hub/test_priority_schedule.py::test_race_judgment_has_no_production_path`
（判定零命中）· `tests/hub/test_jobs_next_retired.py`（真 HTTP 404 + 生产零命中）·
`tests/trainer/test_scope_unrelated_race.py`（R1-10 负向：eval 侧长尾竞速**没有**被误删）·
`tests/remote/test_push_priority_dispatch.py`（6）· `tests/remote/test_pause_budget.py`（4）。

**违反后果**

- 把 `/jobs/next` 或 `race_decision` 当「兼容别名」加回来 ⇒ 两张调度器同时生效，highest 唯一性
  与备份上限一起失效（现象：同 job 被多台机重复烧，日志上像「队列异常」）。
- 顺手删备份副本（把它当竞速遗留）⇒ 掉队救援整条消失，重新掉进「多 worker 无排序硬抢」。
- 删 `HUB_SCOPE_HEADER` 时连**登记表**一起删 ⇒ 避让链输入恒 0，静默失效（独苗也不肯自领或
  反复避让同一台死机）——这正是 R2-2 那条端到端用例存在的理由。

---

### §2026-09-22-goalnn-async-result-upload（2026-09-22，plan/transfer-scheduling **P2.5**：结果回传异步化 —— 把 `out` 从关键路径上摘下来；阶段账新增 `overlap=` 字段）

**决定**：`post_result` 不再同步阻塞主循环。结果**入队即返回**（`remote/result_upload.py::ResultUploader`，
有界队列 + 专用上传线程），主循环立刻去领下一份 job；`--result-upload {async,sync}` 缺省 `async`。
配套三条硬契约：① **退出前必 drain**（`close()` = drain + join，包住整段主循环的 `try/finally`，
覆盖 `break` / `--once` / 热替换 `SystemExit(86)` / 任何异常）；② **绝不丢**（队列满、入队超时、
上传器已收尾 ⇒ 一律**退回同步**发出）；③ **失败响亮**（重试耗尽/确定性拒绝落带 jid 的 `★` 行 +
收尾汇总计数）。记账侧：`out` 的秒数**照报**，阶段行只多一个 `overlap=` 说明它被重叠掉了 ——
判据从「`in+out+ppo+other ≈ wall`」变成「`in+ppo+other ≈ wall`（关键路径）」。

**背景（用户 2026-09-22 给的两组事实，组成完整推导）**：
- **双课程单 worker 是最典型场景**，A 课 rollout 与 B 课 PPO **交错填空** ⇒ **算力已经满了**，
  再快只能把传输从关键路径上摘掉（挤算力没有余地）。
- 现场账 `rollout/in/ppo/out = 45/15/50/25 s`。云机侧只感知 `in/ppo/out`（rollout 在**本机**跑，
  `rollout_src=local` 缺省，账在本机 `rollout_sec`）。**`out` 25s 是 40s 传输里更大的那一半，
  而改造前它全程压在关键路径上**——预取（P2）只治 `in`，`out` 当时无人管。
- 与 P2 是**正交**收益：命中让 `in`→0，`out` 不动；两者叠加才是「传输全部离开关键路径」。

**为什么是异步上传而不是别的**：下一份 job 的字节**多半已在本地**（P2 软持有预取），上传只吃
**链路**、不吃 CPU/GPU ⇒ 两者资源不相交，天然可叠。反过来「让 hub 接受更晚的结果」或
「少回传内容」都不解决**关键路径占用**（前者改变语义，后者是 minimize-payload 的另一条线）。

**否决项**：
- 只把 `post_result` 挪到别的线程但**无人收尾** ⇒ 进程退出时队列里的结果随 daemon 蒸发，
  现象是训练侧干等租约过期才「发现」——**静默**，正是本仓最贵的一类事故（3.5 小时静默那族）。
- async 下**照旧在 finally 收账** ⇒ `out` 还没记进来就 flush，阶段账把回传读成 `0s`
  （最该看见的一段凭空消失），且落定回调会再收一次 = 每 job 两行账。
- 把 `out` 从阶段账里**删掉**（只报 overlap）⇒ 读成「回传不花钱」（链路照样跑满），
  比错报更危险。
- 队列**无界**（永不背压）⇒ 结果是大 dict（权重），链路长期卡住时无界涨内存；
  正确方向是背压 + 超时退同步。
- `--once` 不等落定就判成败 ⇒ 回传失败被静默当成成功（退出码 0），而 smoke 只判 returncode。

**违反后果**：任何「让结果回传重新同步阻塞」的写法都会把 `out` 那 25s 重新压回关键路径
（双课程交错下 = 每份 job 白等 25s，吞吐掉约两成）；任何「退出不收尾」的写法会丢结果且**不报警**；
任何「revert 时只删 async 但留着 `could`-style 半状态」的写法会让记账与关键路径口径分叉。
回退粒度 = `--result-upload sync`（逐字回旧行为，无需改代码）或按 commit revert。

**落地物**：`remote/result_upload.py`（新：`ResultUploader` / `UploadTask` / `Outcome` /
`RESULT_UPLOAD_MODES`）· `remote/worker.py`（`worker_loop` 接线 + `_result_settled` 落定回调 +
job 级 `uploaded` 标志 + 主循环 `try/finally` 收尾 + `--result-upload`；`_wire_flush(wall_end=)` +
`overlap=` 字段；`WIRE_MAX_JOBS` 4→8）· `tools/wire_report.py`（可选 `overlap=` 组 +
`out_overlap_sec` + 渲染行；旧日志缺省当 0）· `tests/remote/test_async_result_upload.py`（新，18 例）·
`tests/remote/test_wire_report.py`（async/sync 对照 + 旧日志兼容）。设计稿 `plan/transfer-scheduling.plan.md`
§1.1 / §4 P2.5 / §9.5；进度 `docs/nn/remote-transport.md` §31。

---

### §2026-09-24-offline-it0-baseline

**背景**：离线腿（`rollout_src:'run'`）没有 it0 读数——云机 `offline_eval.due()` 对 `it<1` 恒 False、
本机主循环不在场上；而控制台的配对基线必须有 it0 才不随 run 起点漂移（跨腿配对失去共同锚，见
`docs/nn/remote-transport.md` §42）。

**决定**：把这一格交给**控制台在离线开课那一刻**补评（`launchEvalA(course, '', 0, {baseline:true})`），
评课程活动权重 `out`（= 任务包 `init_weights` 同一份字节 = 段起点 W(0)），`iter` 恒 0，同 wver 已落账
即早退；**云机侧一律不动**。判据按 wver（不是按「开课次数」）——换起点权重才重评。

**被否决**：
- **云机侧评 it0**（`due()` 放行 `it==0` + boot 期用包内 init_weights 评一轮）：字节同一性由构造保证，
  但要在云侧另接一套派发/账本/产物目录约定，而 hub 侧 `dispatch_eval_round` 本来就是两腿共用那条路
  （`iter=0` 与 A-eval 的账本隔离早已为共存设计）。收益（消灭秒级时序竞态）不抵接线面。
- **控制台加「补跑 it0」按钮**：UI 改动 + `dashboard/src/server/build.ts` 三件套，而恢复路径已有等价物
  ——「停课 → 重新开课」会再派一次（同 wver 命中即秒退，代价零）。
- **包内 `init_weights` 自动对账**：要在导出/评估之间搬一份可写快照，成本不抵收益；改为在
  `[evalA] … wver=…` 日志行里留核对入口。

**违反后果**：① 缺 it0 ⇒ 配对基线退化成「首条 eval 轮」（跨腿不可比，`iters.ts:1034`）；
② baseline 的 `iter` 被写成非 0 ⇒ 控制台把它当成那一轮的读数（启动期已响亮拒守护）；
③ 幂等判据若改回 `baseline_summary_landed(课程目录, …)` ⇒ 恒 False，每次开课白评一轮；
④ `--ckpt ''` 落到 python 手里是 `.`（存在）⇒ 拿目录算指纹（TS 侧空就不传 flag，已守护）。

**落地物**：`nn-training/trainer/eval_a_once.py`（`--baseline` / ckpt 缺省取 `ns.out` / `iter` 必 0 /
同 wver 早退 / 透传 `baseline`）· `dashboard/src/server/eval-a-run.ts`（`evalAArgs` 纯函数 + opts）·
`dashboard/src/server/actions/course-lifecycle.ts`（`shouldAutoBaseline` + 开课后 best-effort 派发 + 回执 note）·
`nn-training/tests/trainer/test_eval_a_once.py`（+4 例）· `dashboard/tests/eval-a-baseline.test.ts`（新）·
`dashboard/tests/course-lifecycle.test.ts`（逃生阀 + 不派发断言）。plan：`plan/offline-it0-baseline-eval.plan.md`。

---

<!-- OLD-NUMBER-MAP: 自动生成，勿手改 -->


---

> **第二轮归档（2026-10-11）**：`DECISIONS.md` 第三次瘦身把 **2026-09-24 起、正文 >12 非空行**的 **40** 条决策全文按主题落到本节（第一轮 2026-09-23 见上文）。家族分组只归类、只连线，结论与理由一律引原文；`DECISIONS.md` 索引行末尾的指针 = `docs/nn/remote-transport.md` §32「决策正文归档」· 锚 `### §<id>`。

**家族谱系（同一问题的先后进展按主题归并，先后为时间序）**

- **A｜角色路由与离线腿收尾**（6 条，2026-09-25）：`§2026-09-25-goalnn-role-routing` → `§2026-09-25-goalnn-offline-leg-retired` → `§2026-09-25-goalnn-online-worker-no-bun` → `§2026-09-25-goalnn-cloud-cpu-ledger` → `§2026-09-25-goalnn-rollout-reap-wedge` → `§2026-09-25-goalnn-eval-round-retry`
  - 末条决定（原文节录）：`§2026-09-25-goalnn-rollout-reap-wedge` 把 rollout 腿的「机器级停滞」改成轮内重投，……
- **B｜离线任务包与产物交换**（6 条，2026-09-24～10-04）：`§2026-09-24-goalnn-opt-blob-diet` → `§2026-09-24-goalnn-offline-local-first` → `§2026-09-25-goalnn-offline-switch-auto-bundle` → `§2026-09-25-goalnn-offline-task-discovery` → `§2026-10-03-offline-pack-truncation-and-ref-blob` → `§2026-10-04-goalnn-offline-eval-backfill`
  - 末条决定（原文节录）：新 `dashboard/src/server/offline-eval-backfill.ts`（纯选择 + 增量账本索引 + 编排）；……
- **C｜课程封存**（2 条，2026-09-26）：`§2026-09-26-course-archive-compress` → `§2026-09-26-course-archive-guard-and-startpoint`
  - 末条决定（原文节录）：① **新鲜度升为与 marker 无关的第二道闸**：目录新鲜（不论有无 marker）默认拒绝封存；……
- **D｜hub 回灌 / 模式切换 / 离线接管**（7 条，2026-09-26～10-07）：`§2026-09-26-hub-mode-restore-enabled-only` → `§2026-10-03-goalnn-auto-offline-handoff` → `§2026-10-03-goalnn-auto-offline-handoff-t6` → `§2026-10-03-goalnn-switch-mode-drops-jobs` → `§2026-10-03-goalnn-offline-seize` → `§2026-10-05-goalnn-offline-online-status-switch` → `§2026-10-07-offline-busy-gate-anchor`
  - 末条决定（原文节录）：三处，全是换判据、不加机制。① `_busy_locked` 的交接窗口锚从 `claimed_at` 换成**本次……
- **E｜租约 / 派发 / 节点自注册**（7 条，2026-09-24～10-10）：`§2026-09-24-job-identity-collision` → `§2026-09-25-goalnn-prefetch-p0-not-preempt` → `§2026-10-01-goalnn-lease-orphan-reap` → `§2026-10-06-goalnn-pull-replica-any-unfinished` → `§2026-10-08-goalnn-dispatch-model` → `§2026-10-09-goalnn-course-workers-removal` → `§2026-10-10-goalnn-rollout-node-auto-register`
  - 末条决定（原文节录）：`POST /admin/nodes/register/unregister` + `GET /admin/nodes`（Bearer = `HUB_TOKEN`）由 hub……
- **F｜传输让路税**（1 条，2026-10-02）：`§2026-10-02-goalnn-transfer-residual-yield`
  - 末条决定（原文节录）：让路条件化（**最老在途**控制请求 ≥ `YIELD_AFTER_SEC_DEFAULT=1.0s` 才让）+ 按传输累计 ≤5s；……
- **G｜自主段起点与打包新鲜度**（2 条，2026-10-04）：`§2026-10-04-goalnn-opt-blob-must-ride-the-pack` → `§2026-10-04-goalnn-pack-freshness-on-handoff`
  - 末条决定（原文节录）：（判据 = 「包是否仍代表当前起点与当前代码」，全在控制台侧判）：……
- **H｜补传腿与自主 worker 收工**（3 条，2026-10-07～10-10）：`§2026-10-07-goalnn-offline-deliver-isolation` → `§2026-10-07-goalnn-offline-graceful-exit` → `§2026-10-10-goalnn-deliverproc-final-flake`
  - 末条决定（原文节录）：① 慢层用例的**杀点同步到磁盘证据**（账本记全 3 轮 + `result_done`；不是 hub 那边的计数），……
- **I｜云机日志与 worker 身份**（2 条，2026-10-04～10-06）：`§2026-10-06-goalnn-cloud-worker-log-diet` → `§2026-10-04-goalnn-worker-readable-name`
  - 末条决定（原文节录）：① 判据唯一实现 `common/env_probe.py`（纯函数）：env = `kaggle_secrets` /……
- **J｜集群代码快照**（3 条，2026-10-10）：`§2026-10-10-goalnn-cluster-code-snapshot` → `§2026-10-10-goalnn-cluster-code-snapshot-ts` → `§2026-10-10-goalnn-cluster-code-snapshot-ui-hatch`
  - 末条决定（原文节录）：组件卡在**建快照的那个进程行**上贴一枚 `code <sha12>` 徽章……
- **K｜aistudio 传输硬化**（1 条，2026-10-11）：`§2026-10-11-goalnn-aistudio-transfer-hardening`
  - 末条决定（原文节录）：只做传输层省税（A1 预取自停 / A2 让路自停 / A3 持久缓存根+容量上限 / B1 批量 blob /……

**家族 A — 角色路由与离线腿收尾**

### §2026-09-25-goalnn-role-routing（2026-09-25，plan/online-offline-role-routing.plan.md）
> 决策 `DECISIONS.md` §2026-09-25-goalnn-role-routing。归档 2026-10-11（第二轮瘦身）。

**「该由哪个盘执行」成为 job 的不变式**：`manifest.role ∈ {offline, online}` 在**发布时**定死
（`publish_job`，`kind` 的同一快照：`run ⇒ offline`；`iter/ppo/bc ⇒ online`；`MANIFEST_KINDS`/`KIND_ROLES`
共用一份全集 + 穷举用例）。**闸下沉到 `_JobStore._claim_locked`**（租约写入的唯一临界区）⇒ 四条认领腿
（`claim_next` / `peek`+`claim` / 按 id 直领 / **push 派发**）天然同源；判据函数只有一份
`role_blocked(job_id, role) -> "" | "parked" | "role"`（派发面用它过滤候选、临界区用它拒绝）。
**两道正交的闸**：归属闸（job 级，`manifest.role`）+ **停摆闸**（课程级，`mode=offline` 且请求方不是
离线盘——2026-09-20 的既有语义，**保留**：离线课的活留给切回在线，`pending_n` 不降）。
worker 侧**复用既有载体**（`CFG["offline_worker"] → --offline → X-Battle-Offline: 1`，头名与取值逐字节不变，
只把语义从「能力」升为「归属」），且 **peek 与 claim 两跳都带**（旧代码里 claim 从不带这条头）；
取包端点 `_get_task_pack` 补 mode 闸（只在「表里有它且明确 online」时 409；冷课/未扫到的课放行）；
`/admin/queue` 每行加 `roles: {jid: role}`（**不**报 `claimable` 布尔——它是相对请求方角色的属性）。
**行为变更**：带 `X-Battle-Offline` 的盘**不再兼领在线盘的活**（一个盘一种任务，用户 2026-09-25 裁决）
——这**supersede `§2026-09-19` 的能力语义**（原 `protocol.py`「带标 worker 仍可领在线课」）：`kind=run`
整段**确实**由在线盘跑得动（审计 §3）⇒ 能力闸拦不住「有能力的盘接走不属于它的活」，判据必须是角色。
顺带修：`rl/cli.py --rollout-src` 的默认从 `_d("rollout_src", …)` 改为字面量 `"auto"`（旧写法把顶层
`rl.rollout_src` 读成 argparse 默认值 ⇒ `_rollout_source` 早返回 ⇒ **课程级配置被整个忽略**；顶层仍在兜底链里）。
**被否决**：新增独立 `X-Battle-Role` 头 / `--role` 参数（= 第 4 个模式载体，且旧 worker 不带新头会静默掉线）·
`role` 进 `MANIFEST_OPTIONAL_DEFAULTS`（静态默认值 = 第二个事实源）· `NN_ROLE_ROUTING=0` 回退开关
（把「一个盘一种任务」变成**可选**，正好在最需要它的混部期复现事故；回滚面 = 笔记本开关 + 本提交同批）·
只在各调用点分别加闸（push 腿必然漏——它就是本轮的第一个洞）· 归属缓存永不失效（重发覆盖 manifest 即谎报；
改为 `publish` 里 pop）。**违反后果**：归属写在调用点 ⇒ 新加一条腿就静默绕过闸；归属读 mode ⇒ 每切一次模式
历史 job 跳一次（本轮事故：两小时前缺 bun 被拒的 `kind=run` job 被另一块盘领走）；claim 不带头 ⇒
带标 worker 自锁（peek 说能领、claim 当场拒）；取包端点不查 mode ⇒ 离线盘能取走在线课的包跑整段（L6）。
—— 全文（症状 / 三条根因 / 落地表 / 被否决策 / 真机验证点）→ `docs/nn/remote-transport.md` §47 · 锚 `## §47`

### §2026-09-25-goalnn-offline-leg-retired（2026-09-25，plan/online-offline-role-routing.plan.md §7）
> 决策 `DECISIONS.md` §2026-09-25-goalnn-offline-leg-retired。归档 2026-10-11（第二轮瘦身）。

**「离线 = 本机发一份 `kind=run` 队列项、随后等 8h」这条腿退役** —— 离线场景**没有「一整段」这个
中间概念**（用户 2026-09-25 口径）：云机接手一门课就一直跑，直到 ① 跑完课程 ② 云机配额用尽
③ 人工停机/停课，**能传回来多少是多少**。离线课的唯一载体是**任务包**（`--export-bundle` →
云机 `battle.offline.ipynb`：`/offline/tasks` 清单 → 取包 → 跑完逐轮回传 → 控制台导入产物）。
落地（P5，逐条都在代码里）：

1. **砍在发布点，不砍配置**：发布端（发一份带段长的队列项那个方法）删除，
   `RUN_WAIT_DEFAULT_SEC` / `_run_wait_sec` / `--run-wait-sec` / `rl.run_wait_sec` 一并退役（**没有
   8h 白等这回事了**）。配置里的 `rollout_src=run` + `run_iters` **保留**——它是「这门课由云机
   接手」的既有声明，也是导出腿的终点口径（删字段会让 `resolve_collect_mode` 落回 `COLLECT_LOCAL`
   ⇒ **本机偷偷自己采样、与云机双跑**）。
2. **本机循环遇离线课干净收官**：`resolve_collect_mode` 的 `COLLECT_SEGMENT` → `COLLECT_OFFLINE`
   （来源 `run` **或**写了终点值 ⇒ 离线，**绝不**回落本机采样）；`step_course_iter` 打一行指路
   （`battle.offline.ipynb`）后返回 `ROUND_OFFLINE_EXIT`：不采样、不发队列项、不等待、不进账本
   （不是失败：不落 `iter_error`、不计连击）。该课的权重/读数由**产物导入**推进本机账本。
3. **无消费者改成当场报错**：`_remote_ppo_publish` 是 `kind=run` 的唯一咽喉 —— 带 `plan_bytes`
   而不带 `export_path` ⇒ `SystemExit`，消息指路取包链与本机该走的那一步（任务包）。
   worker 侧对 `kind=run` **响亮拒收**（最前，零指令零下载）：不是「当成 iter 跑一轮」——半跑会
   产出权重、让控制面看着像在推进，而 hub 侧早就不等了（那是最难查的静默分叉）。
4. **离线盘报名**（R3：离线盘在 hub 眼里是匿名的）：`offline_boot` 的每个 hub 调用都带
   `X-Battle-Offline: 1`（与 job 腿共用同一份归属判据；本模块不 import `remote.*`，两份字面量由
   测试守逐字相同），hub 在 `/offline/*` 前缀记一次 ⇒ `/admin/queue.offline_disk` 报
   `recent`/`last_seen_ago` + **`stale_jobs`**（还挂着的离线待领项 = 盘上遗留 / 手写参数 /
   混部期旧 hub）+ `hint`。这是「本环境有没有离线盘」**唯一**的报到面（此前恒为空）。
5. **保留的两条能力（用户点名，一个字节都不改）**：① 离线云机**串行跑多门课**（清单 + `drain`
   驻守 + 租约 + 预算/空闲上限）；② **notebook 不写课程名**（`requested_courses` 空 ⇒ 清单发现）。
   所以「报名」只能是**这块盘的身份**，不许做成「每门课一个开关」。

**被否决**：① 取向 2「保留这条腿、只给离线盘」——`role=offline` 的消费者**当时并不存在**（全仓只有
测试设过 `CFG["offline_worker"]`），要成立就得新造并部署一个，而它的活已被取包链完整覆盖
⇒ 一个任务两个执行者，正是 2026-09-25 云机接错盘事故的结构；② 在 `setCourseMode` 里**删配置字段**
来关掉这条腿（见落地 1：会静默退回本机采样、与云机双跑）；③ 只做「熔断」（单独用 = 每次切离线先
白等一轮，且不解决「两个执行者」的结构）；④ 把 `remote/run_loop.py::run_plan_job` 一并删掉
（它无生产调用者了，但它是「从首轮结果续下去」的唯一入口，`tests/remote/test_run_loop.py` 的 4 组段语义
回归挂在它上面——删它等于把这些回归一起删）；⑤ 加回退开关（`NN_ROLE_ROUTING=0` 那类）——
会把「一个盘一种任务」变成可选，而它正是这次事故的判据。

**违反后果**：留着旧腿 ⇒ 队列项无人能领、本机白等 8h，而日志一切正常（队列不降、没人报错）·
在配置里删字段 ⇒ 本机与云机**双跑**同一门课（两份权重、账本互相污染）· 只在测试里改断言而不动
生产枚举 ⇒ 第 5 条认领/发布路径静默绕过归属闸 · 把「报名」做成每门课的开关 ⇒ 用户点名的两条能力
（多课程串行 / 不写课程名）当场作废。
—— 全文（口径、R1–R4、残留清单、DoD）→ `plan/online-offline-role-routing.plan.md` §7 ·
档案 `docs/nn/remote-transport.md` §48 · 回归 `nn-training/tests/trainer/test_offline_leg_retired.py`

### §2026-09-25-goalnn-online-worker-no-bun（2026-09-25，plan/online-offline-role-routing.plan.md §9）
> 决策 `DECISIONS.md` §2026-09-25-goalnn-online-worker-no-bun。归档 2026-10-11（第二轮瘦身）。

> 前身：同日 16:39 曾立过一条 `…-cloudflared-notebook-retired`（「把 cloudflared 盘退役」）——
> **那条是误判，已于当日全量撤回**（notebook 已恢复原状）。留下这个错形状，防止再犯。

**裁决（两块盘的分工与 bun）**：在线 worker 的两块盘 —— `battle.tailscale.ipynb`（**tailnet**）与
`battle.cloudflared.ipynb`（**cloudflared 公网隧道**），服务**不同的云机网络环境**，**都保留**；
且**都不跑 rollout** ⇒ 两块盘**不装 bun、也不传 ts 代码**。
bun 只属于**自己跑 rollout 的链**：`battle.offline.ipynb`（Kaggle/TPU，Kaggle 不给 tailnet ⇒ 只能走
cloudflared 隧道进 hub，它自己跑 rollout）与采样节点 `rollout.cloudflared.ipynb`。

**拦截的错误形状（两条，都得记住）**：
① **退役**：把「能力归属」（谁跑 rollout）当成「接入方式」（怎么连到 hub）来判 —— 能力重叠 ≠ 入口冗余；
公网隧道的机器进不了 tailnet，那块盘就是它**唯一**的路。
② **补装 bun**：把「在线腿收到 kind=iter 却被拒单」当成「盘少了 bun」去修（§46 那修法）——
真正的错是**不该给不跑 rollout 的盘派 kind=iter**，而不是让它们也装上 bun。

**落地**：`remote/tailscale_boot.py` 的 `ensure()` 不再调 `ensure_bun`；`BUN_INSTALL_URL` /
`bun_path()` / `ensure_bun()` 三处**退役**（无消费者）；`remote/iter_rollout.py::resolve_bun` 的拒单
消息改成「这份活派错了盘」+ 指路；`tests/remote/test_tailscale_boot_bun.py` 重写成三条边界的守卫
（在线盘 4 份源码 + 2 个 ipynb 零 bun 安装 / 退役符号不许回来 / 跑 rollout 的盘**必顶还有** bun）。
`kind=ppo` 本来就不碰 bun 与 ts_code（零下载自检与 `_ensure_ts_code` 都只在 `kind == "iter"` 分支），
所以「不传 ts 代码」这一半不需要新代码 —— 守卫用例把它钉住了。

**被否决**：① 退役 cloudflared 盘（见上 ①）；② 给 cloudflared 线也补装 bun（见上 ②）；
③ bun 改由 hub 随包下发 / 发布 `bun build --compile` 产物（本仓无此流水线）—— 两条都是为「本不该发生的
派单」修路；④ 「派单前按能力筛节点」（L3.1）—— 本次不做（另题），但拒单消息已带指路。

**违反后果**：把 bun 安装加回在线引导链 ⇒ 两块盘重新背上「公网 curl + 必须在改代理之前」的顺序
硬约束，而这件根本不需要发生；把「不跑 rollout」的盘派上 kind=iter ⇒ 每单零下载空转（安静）。

**回归**：`nn-training/tests/remote/test_tailscale_boot_bun.py`（5 条）· `tests/remote/test_ts_offline_install.py`（去桩）。
—— 全文（分工表、实施表、DoD、误判留档）→ `plan/online-offline-role-routing.plan.md` §9 ·
档案 `docs/nn/remote-transport.md` §49

### §2026-09-25-goalnn-cloud-cpu-ledger（2026-09-25，云机 rollout 卡死取证）
> 决策 `DECISIONS.md` §2026-09-25-goalnn-cloud-cpu-ledger。归档 2026-10-11（第二轮瘦身）。

**云机上的「rollout 卡死」= 两条 CPU 腿同时开满 + 池的回退放大**（不是导出器坏了、也不是局真的
卡住：超时局 `rc=<仍在运行>`、尾行只到 `[features] native 启用`，是**活着的慢局**）。三处落地：
① `run_loop._maybe_cloud_eval` 提交后**有界等**本轮云机评估收线（`EVAL_ALTERNATE_WAIT_SEC=300`）
——「rollout 与 eval 交替跑、互不预留」从注释假设变成**代码保证**（旧版的提交点恰好落在下一轮
rollout 的开跑瞬间 ⇒ 两条腿同时各开满一份 ⇒ 成批踩 5s 硬顶）；
② `serve_pool` 加**熔断**（累计回退 ≥ `max(4, workers//4)` ⇒ 余下局改一次性、**不再补位/重建
worker**）+ 补位就绪等待受**本次尝试硬顶**约束 + 回退行**带 kind/label/where**且只留前 5 条详情
（「一次超时 = 三份进程」是「越回退越慢」的正反馈，必须有刹车）；
③ **核数按物理数目**：`platform_utils.effective_cores()` = min(cgroup 配额, 亲和掩码) 优先，
`os.cpu_count()` 只当最后的兜底 —— 容器里它报的是**宿主机**核数（Kaggle 实测 224，而 cgroup
只给 **96**），所以日志里那个 `workers=220` 本身就是 2.3× 超订的产物（不是「这台机器有 224 核」），
两条腿各开满时真实超订是 4.6×；
④ `iter_rollout` 按该核数夹取 hub 给的并发（旧状态只有 `MAX_WORKERS=256` 一道闸；云机
220→92），夹取进轮末日志、`NN_ROLLOUT_WORKERS_MAX=0` 可关；
⑤ **「本机几核」只允许一个答案**（同日收尾）：口径铺到所有**定并行度**的入口 —— TS 侧新增
`tools/lib/cores.ts`（`cgroupCpuQuota` + `affinityCores`（`/proc/self/status` 的 `Cpus_allowed_list`，
Node/Bun 无 `sched_getaffinity`）+ `hostLogicalCores` 兜底，逐条镜像 `effective_cores`），消费方 =
`worker-pool.physicalCores`（⇒ `eval-course-ckpt`/`export-*`/`sim-pool`/`m1-eval` 的默认 worker 数）、
`sampler-agent` 的 `CPUS`（默认 `workers` **与**上报的 `cpus`）、`perf-cmp-rollout` 的核探测、
`dashboard/src/core/venv.ts` 的 torch 线程数；python/脚本侧补 `rl/cli.py --workers`、
`nn-python-gate.sh` 的 `-n`、两个 notebook 的并发单元格。**夹取只降不升** ⇒ 裸机/dev 机逐位不变
（本机 16 核读数不变）。dashboard 因此多消费一个仓根模块 ⇒ 已同步 `.github/workflows/dashboard.yml`
的 paths（`dashboard/tests/ci-scope.test.ts` 钉这条边）。
**被否决**：抬高 5s 单局硬顶（用户口径「>5s 肯定不正常」，而本案的慢局正是被超订挤慢的，
抬高只会让它更久停在超订态）· 给 eval 预留核数（2026-09-22 已否；按物理数目定池后 rollout
就吃掉 96 核的大部分，预留等于停掉云机评估——真交替能同时满足两边）· 评估挪到另台机
（没有这条设施，且语料/口径必须与 in-loop 同一份）· 继续用 `os.cpu_count()` 当核数（容器里
它是宿主机的数字，不反映配额——本轮的 220 就是从它算出来的）。
**违反后果**：两条腿同时开满 ⇒ 每轮成批超时并触发回退放大（现场：整轮 4 分钟 `[run]` 零行）·
池无熔断 ⇒ 一个环境抖动就能把节点推入「回退越多、进程越多、越慢」的死循环 · 节点不夹取 ⇒
小核数节点被 hub 的导出机规模打爆 · 回退行不带 kind ⇒ 一屏同形行，分不出哪条腿（本轮排查的
第一道坎）· 只改一处核数读数 ⇒ python 按 96 算、TS 工具/脚本按 224 算，同一次跑里两个口径
（`eval-course-ckpt` 的默认 worker、agent 上报的 `cpus`、gate 的 `-n` 都还在按宿主机数排）。
—— 全文（现场读数 / 三条根因 / 落地表 / 下次真机该看的四个读数）→ `docs/nn/runtime-opt.md` §23 · 锚 `## §23`

### §2026-09-25-goalnn-rollout-reap-wedge（2026-09-25，云机 rollout 二次卡死取证）
> 决策 `DECISIONS.md` §2026-09-25-goalnn-rollout-reap-wedge。归档 2026-10-11（第二轮瘦身）。

**现场**：battle.offline.ipynb × x20-dodge-l3（96 核配额）。§23 的三件套都已生效（`workers=92`、
健康轮 336 局 3.29s、熔断会响），但两次各损失 15–24 分钟：开跑 5s 内 ≥23 局踩硬顶 ⇒ 熔断 ⇒
随后 `进度=271/336 games settled (910s)` 一行不动（890s 里零结算），两条同批回退局的重试行
在 910s 那一刻才出现，且写着「上次：rollout 单局超时（5.0s > 硬顶 5s）」。

**根因**：`p.kill(); p.wait()` **没有上限**。超时行里的 elapsed 是 kill **之前**算的（所以照旧
写 5.0s），而 890s 花在 kill 之后的**回收**上——子进程卡在不可中断的 IO（D 状态）时 SIGKILL 要
等系统调用返回才生效。一条线程不返回 ⇒ 整轮收不齐（后面的 65 局连开始都开始不了）。
**放大器**：熔断（§23）把余下每一局推去**一次性冷启动**，而手上 70 个**暖** worker 空转——
那正是它要掐掉的正反馈；「不再补位」被实现成了「余下局全走一次性」。

**变更**：① `platform_utils` 新增 `popen_own_group`（POSIX 进程组）/ `kill_process_tree`（SIGKILL
整组、不等回收）/ `reap_bounded`（有界回收）/ `keep_unreaped`+`sweep_unreaped`（收不了尸的记账）
与 `KILL_REAP_SEC=5.0`（全仓唯一那个数）；② 两条 CPU 腿（`iter_rollout` 的逐局、`eval_local` 的
抓取）都改成进程组 + **有界**回收；③ 回收不了 ⇒ **`UnreapableChildError`**（`RetryableError`
子类）：本局**不就地重跑**（同一 `w{i}/` 上再起一个写者 = 半截/交错 shard = 静默错数据）；
④ 熔断语义收窄为 **只停补位**（暖 worker 继续服务、一个都不新建）；⑤ `game_watch.STALL_WARN_SEC=120`
+ `stall_line`：整轮停滞时点名（进度行只在「有局结算」时才打 ⇒ 全卡住时它们一起哑，这就是
890s 零行的成因）；⑥ **重投放在轮内**（用户口径「失败就重试，不许关云机让任务失败，也不许空转
烧配额」）：`run_iter_rollout` 自己接住 `UnreapableChildError`，**只补没产出的那几局**（已结算的
局不重跑，先 `_clean_attempt` 清掉半截产出），不睡、不报失败、不消耗调用方重试预算 ⇒ 训练腿与
云机都不受影响；重投次数缺省**不限**（`ENV_ROUND_RETRY_MAX` 是操作员退出阀，缺省 0=不限）；
**为什么不能扔给外层**：外层每条腿预算极小（云机自主段 `run_loop._run_with_retries` 只有 3 次）
⇒「一台机器短管卡住」会直接把整段训练判死；⑦ `worker_loop` 保留同名分支作为回落：
能上抛到那里的（操作员设了上限 / 非 rollout 腿）只做「还租约 + 立即重领」，不睡、不报失败（hub
只对**租约过期**计毒包，主动 release 不算 ⇒ 反复重投不会把自己冻死）。

**被否决**：收不了尸就**原地重跑这一局**（静默错数据的入口）· 熔断=停用整池（旧实现，等于在最挤的
时刻把每一局都换成冷启动）· 抬高 5s 硬顶（§23.3 已否，且本条的慢局是被系统事件挤慢的）·
给「回收不了」加固定等待/固定重试（把机器问题记在内容头上，且那个等待又是无上限的风险）·
**退避/冷却（试过 30s，用户当天否决）**：云机按分钟计费，机器卡死的那 15 分钟里睡掉的分钟
就是白烧的配额；而要的东西（别把整轮反复重投打在被卡住的机器上）由「**只补没产出的那几局**」
回答 —— 重投不再是「336 局重跑一遍」，而是接着把它没做完的那几局做完（既不空转也不浪费）·
把重投扔给调用方重试预算（3 次即判死整段训练）· 拿 `FREEZE_AFTER_RECLAIMS` 当刹车（主动 release
刻意不计数，否则诚实重试会被冻成毒包）· 拆掉 `_clean_attempt` 的全树 rglob（与 `scan_shard_dirs`
同口径，收窄 = 半截 shard 会被当成产出）。

**违反后果**：任何一处裸 `wait()`/`communicate()`（无上限）⇒ 一条线程就能把整轮按住且**日志看不出
来**（elapsed 是 kill 之前算的）· 熔断写成「余下局全走一次性」⇒ 卡死时反而最大化进程 churn ·
进度/心跳只挂在「有局结算」上 ⇒ 全卡住时零日志，operator 只能看着机器卡死 ·
把「机器级停滞」当成一轮失败扔出去 ⇒ 3 次就把整段训练判死（云机白烧）· 重投时**重跑整轮** ⇒
机器卡 15 分钟就白烧 15 分钟的重复活（要的是「只补没产出的那几局」）。
—— 全文（现场读数 / 根因 / 落地表 / 否决项 / 下次该看的四个读数）→ `docs/nn/runtime-opt.md` §24 · 锚 `## §24`

### §2026-09-25-goalnn-eval-round-retry（2026-09-25，eval 腿对齐机器级停滞口径）
> 决策 `DECISIONS.md` §2026-09-25-goalnn-eval-round-retry。归档 2026-10-11（第二轮瘦身）。

**现场/来历**：`§2026-09-25-goalnn-rollout-reap-wedge` 把 rollout 腿的「机器级停滞」改成轮内重投，
但**eval 腿只改了一半**：`rl/eval_local.run_eval_runner_capture` 已经用进程组 + 有界回收（收不了尸
就 `keep_unreaped`），可它把那一态**当成普通超时上抛** ⇒ `run_cloud_eval.run_one` 的通用分支把它当
内容失败：原地重跑 3 次、失败就记一轮 `failed` ⇒ 这一轮**永远缺一个读数**（且没有任何重订机会：
评估腿的调用方 `CloudEvalRunner` / 云机自主段不重试，rollout 腿的 3 次预算也不盖它）。

**变更**：① `UnreapableChildError` 的**定义**上移到 `remote/protocol.py`（与 `RetryableError` 同册：
它是**两腿共用**的分类语义），`remote/iter_rollout.py` 只 import 它当模块属性（worker.py / 用例
零改动）；② `run_eval_runner_capture` 在「SIGKILL 之后 `KILL_REAP_SEC` 内连输出都收不回来」时抛它
（普通超时照旧 `TimeoutExpired` —— 分类就住在抛出点上）；③ `run_cloud_eval` 加**轮循环**：
`except UnreapableChildError` ⇒ 本局**不原地重跑**（同一 `eval-<it>-s<stage>-d<seed>/` 上可能还有
活写者 ⇒ 半截/交错的 `_eval_report.json`）、**不记 `failed`**，只把它记进 `machine_stuck`；一趟跑完
若有它的局，就用 `eval_done_keys` 算缺口**只补没评的局**（已落账的不重跑 = 不空转），投前
`rmtree_best_effort` 清半截产出，然后重投；④ 重投次数缺省**不限**（`NN_EVAL_ROUND_RETRY_MAX`
是操作员退出阀，缺省 0=不限；到上限**不上抛**——评估腿「永不抛」，抛出去连 summary 都没了——
而是把还没评的局记成本轮 `failed` 并照常收尾）；⑤ 内容面失败（rc≠0 / 落账失败）仍归 `failed`；
⑥ `out` 新增 `roundRetries`（只进日志/诊断，不进 wire），DONE 行在卡过时追加「整轮重投 N 次」。

**被否决**：收不了尸 = 普通超时（把机器的问题记在内容头上 ⇒ 每轮都缺同一批读数）· 原地重跑同一
`game_dir`（两个写者写同一份报告 = 静默错读数）· 把机器级停滞上抛给调用方（`CloudEvalRunner` 只
记一笔 WARN 就走 ⇒ 这一轮白评）· 重投时重跑整轮（机器卡 15 分钟就白烧 15 分钟重复活）· 睡/退避
（云机按分钟计费；且「只补没评的局」已经把「反复重投」的范围缩到真正没做完的那几局）。

**违反后果**：把收不了尸并进 `TimeoutExpired` ⇒ 调用方只能二选一（机器问题记成内容失败 / 内容
失败无限重投）· 用 `seen` 内存计数而非账本算缺口 ⇒ 断点续跑/落账失败时漏补或重复评 ·
在轮内重投时**不**清半截产出 ⇒ 旧写者与被杀进程的产物被当成有效读数。
—— 全文（现场/两腿口径对照/日志样例/下次该看的读数）→ `docs/nn/runtime-opt.md` §25 · 锚 `## §25` ·
同源条目 `§2026-09-25-goalnn-rollout-reap-wedge`（rollout 腿）


**家族 B — 离线任务包与产物交换**

### §2026-09-24-goalnn-opt-blob-diet（2026-09-24，plan/opt-blob-diet.plan.md）
> 决策 `DECISIONS.md` §2026-09-24-goalnn-opt-blob-diet。归档 2026-10-11（第二轮瘦身）。

回传的 `opt` tar 从 `model.pt + opt.pt` 缩成**只 `opt.pt`**；初始权重改走内容寻址的 **`init` blob**
（`BLOB_NAMES` 加 `init`，`sha = manifest.init_weights_fp` —— **复用既有字段，manifest 字段集不变**）。
上行 760,658 → ~491,662 B/轮（x20 it176 口径 **−35.3%**），稳态下行零变化；同一份权重**一个方向只传一遍**。
**可判据的不变量是差值**：去掉 tar 里 `model.pt` 成员 = 本机实测 **−262,790 B（−25.4%）**
（绝对值随 `opt.pt` 可压缩性漂，§40 有口径警告）。
worker 侧五源：payload → `blob_cache` → preloaded → `GET ?name=init` → tar 里旧形状 `model.pt`；
四源皆尽 ⇒ `ProtocolError`（**永不**静默 warm-start），瞬时 ⇒ `RetryableError`；哨兵
`init_weights_fp ∈ {"", "bc"}`（BC job / 全新 run 首轮）⇒ **零 blob 请求**，节点侧索取 `init`
还要过 `manifest.slim` 闸。**稳态零下行依赖 `run_job` 产物段把 `weights.json` 原始字节也写进
`blob_cache`**（与 opt tar 缓存同一手法；缺它每轮净亏 110 KB）。
**被否决**：另写 init 下载路径 · hub 重打 tar · 「同一 worker」当命中判据 · 新增 `init_sha` 字段 ·
保留 `model.pt` 让旧 worker 不炸 · 给 `_resolve_blob` 加 `cache` 开关。
**升级顺序**：停 worker → 升 hub → 升 worker（禁半套回退；混跑时旧 hub + 换机必然响亮失败）。
—— 全文（背景 / 实测量 / 五源 / 顺序 / 落地差异 / 判据 / 未决）→ `docs/nn/remote-transport.md` §40 · 锚 `## §40`

### §2026-09-24-goalnn-offline-local-first（2026-09-24，plan/offline-rerun-local-first.plan.md）
> 决策 `DECISIONS.md` §2026-09-24-goalnn-offline-local-first。归档 2026-10-11（第二轮瘦身）。

**重跑离线 cell 时，起点、计划、代码一律以「机器上已经跑过的那份产物」为准**。决策与实现都落在
`remote/offline_boot.py`（notebook 每次会话从 GitHub raw 刷新它），**不碰 `run_loop`/`bundle` 的导入语义**。
判据（`local_artifacts`）：产物目录三件齐全（`state.json` + `plan.json` + `manifest.json`）⇒ **本机优先**：
`run_loop` 的 argv **不带 `--bundle`**（`--artifacts` 单用），包只当代码/TS 的**备源**；取包改走
`obtain_pack(optional=True)`（只试一次 hub、取不到返回 `None`、不弹上传框、**不 `SystemExit`**）⇒ 本机有
进度时不再为取包白等 30 分钟。`CFG.force_pack=true` 或显式 `CFG.task_zip` = 显式老行为（包覆盖计划/清单）。
有 `state.json` 而缺计划/清单 ⇒ **响亮拒**（让包补齐会重置本机 state 并**重跑**已跑过的 `it-NNN`）。
代码/TS「跟着产物走」：`<dest>/code.zip` → 包 → hub `/code` 逐候选用 **manifest 的 sha** 选中，全部对不上
⇒ 拒（不写 `CODE_DIR`）；选中字节 ≠ 现盘 `<dest>/code.zip` 时**用同 sha 副本修复**（`run_loop` 读的是那份）。
**为什么决策不住在 `run_loop`/`bundle`**：那两份来自**代码快照**（= 本机优先要保护的那份，可能很旧），
新参数传给旧快照要么 argparse 崩、要么静默退化 ⇒ 跨层 version skew。**不变式**：同一进程里住着
① raw 刷新的 `offline_boot.py` 与 ② 产物 `code.zip` 的 `remote.*`，跨这条边界只允许走两条腿都认的东西
（argv/`--artifacts`），不得新增只有新代码认识的参数。
**§8 附则（云机重启 + 包必须跟课程状态走）**：`GET /offline/task-pack` 递包前判
`sha256(tmp/<课>/weights.json)` 是否等于包内 `init_weights.json` 的 sha（导出本来就是 `args.out` 的原字节，
判据可满足）；过期 ⇒ 触发控制台 action `exportTaskBundle`（控制台是唯一打包者）+ **409**（含节流 600s、
连续触发上界 2）；到上界仍过期 ⇒ **照发旧包 + 告警**（不把云机 brick 到 deadline，起点仍由 resume 锚点兜）；
控制台不可达/只读门控 ⇒ 降级 409+指引；**判不了（索引不可读/课程无权重）⇒ 照发**。
**被否决**：`bundle.preserve_existing` + `safe_extract_zip(skip_existing)` + `run_loop --force-pack`
（跨层 version skew；逐件对账读的是**落点**，保留件必然与包索引不符 ⇒ 第一次真实重跑就 `ProtocolError`；
`skip_existing` 会填补 `code.zip`/`it-N/weights.json` ⇒ 包代码 + 本机 manifest 混血，报错还指向"传输损坏"）·
hub 自己重打包（造第二份打包逻辑）· 进度停滞时自动清空 `dest` 重开（**绝不**静默重跑）。
**违反后果**：按包覆盖计划 ⇒ 从旧起点重跑几十上百轮（白烧算力，本条目要修的就是它）；
把进度停滞当成"没什么可做" ⇒ 人看不出下一步是清目录还是等新包。
—— 全文（现状七环 / 判定表 / 评审 F1–F8 处置 / §8 判据与上界）→ `docs/nn/remote-transport.md` §41 · 锚 `## §41`

### §2026-09-25-goalnn-offline-switch-auto-bundle（2026-09-25，plan/offline-switch-auto-bundle.plan.md）
> 决策 `DECISIONS.md` §2026-09-25-goalnn-offline-switch-auto-bundle。归档 2026-10-11（第二轮瘦身）。

**「切离线」这颗开关必须顺手把任务包导出来；包真没有时 hub 替离线课推一次重导；云机侧一门课取不到包
就跳过继续下一门（末尾汇总、全跳过非零退出）**。用户报障 2026-09-25：在线课切成离线后云机 404 白等 28 分钟
才由一句 `SystemExit` 告诉人，第二门课一行没跑。四层同改：① 控制台 `setCourseMode` 在 hub 推送之后跑纯函数
`autoBundleDecision`（八条规则：非离线 / hub 未接受 / 逃生阀 / 导出忙 / 缺起点权重 / **盘上已有包** ⇒ 不导，
有包**不作废**；缺包且可导 ⇒ 起导出；**任何结局都不改 `ok`**）；② 云机 404 日志经 `_http_error_parts`
（HTTPError 的 fp **只能读一次**）打出 hub 的 `path`/`known_courses`/触发回执；③ hub 缺包自愈门
（另一本账 + 上界 3 + 节流 600s，包出现即清零；**候选面 = 盘上的事实**：表里明确 online 才排除，
否则看开课标记）；④ `PackUnavailableError` ⇒ 跳过继续下一门 + 汇总，配置错误/训练失败照旧立即停。
**被否决**：让 hub 自己打包（控制台是唯一打包者）·「有包也重导」（作废旧包 ⇒ 云机在窗口期探到 404）·
按包内 `commit` 与 HEAD 不符判过期（新鲜度只看 `init_weights` sha，比对另开工单）。
**违反后果**：热切离线仍不出包 ⇒ 云机白等满 `wait_pack_sec`（用户花 28 分钟才拿到一行日志）；
缺包路径没有自愈 ⇒ 排障人要自己猜是该重导还是课程名写错；把「全被跳过」与「队列本来就空」合并 ⇒
没活干时响亮失败（两条判据来源不同，见 plan/offline-task-discovery §3.3）。
—— 全文（S1–S6 落码清单 / 评审 F1–F9 + S-1 + X1–X3 处置 / 实测）→ `docs/nn/remote-transport.md` §43 · 锚 `## §43`

### §2026-09-25-goalnn-offline-task-discovery（2026-09-25，plan/offline-task-discovery.plan.md）
> 决策 `DECISIONS.md` §2026-09-25-goalnn-offline-task-discovery。归档 2026-10-11（第二轮瘦身）。

**离线云机不再在 notebook 里写死课程名**：新增只读清单 `GET /offline/tasks`（课程 + 包 + 新鲜度 +
持有者 + 段内进度；`?include=all` 才带 `not_offline`）+ 硬租约三端点
`POST /offline/{claim,heartbeat,release}`（TTL 900s + 60s 心跳、**惰性过期**、**409 而非 403**、
`release` 不覆盖别人的）。**候选面 = 课程表 ∪ 盘上的开课标记**（离线课本机不训练 ⇒ 冷掉后从
1 小时新鲜窗里消失而包还在盘上）。`worker_id` 持久化在 `<work>/.worker-id` ⇒ 同一台机器重跑
判 `mine` 直接续领（否则被自己留下的租约挡到过期，Kaggle 上等于废掉整个会话）。
云机侧 `CFG.course` 退化为**可选覆盖**：填了 = 老行为且**一次都不问清单**；留空 = 问清单 → 领租约 →
取包 → 跑完 → 交还，`served[包 sha]` 防自激（同段重跑 = 回传全判 `duplicate`）；`queue_mode`
缺省 `drain`，受 `session_budget_sec`（**新键**，与逐段 `budget_sec` 是两把旋钮）/`idle_wait_sec`/
停机信号限制；老 hub 只探测一次就降级。**边界**：点名要跑的课取不到包 = 异常（跳过继续、全跳过
响亮失败）；**队列空 = 正常收工（rc=0）**。**被否决**：软占位（两台同跑白烧一张卡，第二份回传被
静默丢弃）· 只靠 `(run_id,it)` 幂等不要租约 · 403 表达租约不匹配（会重演「worker 把它读成
ProtocolError ⇒ 停腿」）· 租约参与回传。**违反后果**：清单只认课程表 ⇒ 冷课永远等不到云机；
租约不绑定持久 worker id ⇒ 中断重跑白白等满 TTL；把「清单空」与「全被跳过」合并 ⇒ 没活干时响亮失败。
—— 全文（规则表 / 兼容矩阵 / 评审 G1–G7 + S-1 + X1–X3 处置）→ `docs/nn/remote-transport.md` §44 · 锚 `## §44`

### §2026-10-03-offline-pack-truncation-and-ref-blob（2026-10-03，用户报障×2：半截任务包被当成功 / 离线包缺 kickstart ref 字节）
> 决策 `DECISIONS.md` §2026-10-03-offline-pack-truncation-and-ref-blob。归档 2026-10-11（第二轮瘦身）。

- **背景（事故一）**：Kaggle 取包 `task-pack` 声明 `Content-Length=4322911`，隧道在 3670016
  （**14×256KB**）处干净 FIN，而引导期护栏记 `attempts=1 rerolls=0`（= 成功）⇒ 半截 zip 落盘
  → `read_pack_index` 才炸 `BadZipFile: File is not a zip file`（未捕获 ValueError ⇒ 整场多课程
  会话陪葬、后两门课未跑；重跑一次 cell 就好）。机制：**`http.client` 对 `read(amt)` 的提前 EOF
  故意不抛 IncompleteRead**（兼容）⇒ 旧 `_read_body` 只看 EOF、不看「已收 == 声明长度」。
- **背景（事故二）**：x20-adv-hurt（`kickstart_ref: true`，kk=0.1）云机 it1 的 PPO 装载失败：
  `/jobs/…/blob?name=ref` 重试 3 次仍 `ValueError: unknown url type`（相对路径 ⇒ 空 base_url）。
  发布 slim 后 manifest 只剩 `ref_sha`（`blob.ref` 379114B 就在 job 目录，sha 逐字相符），而
  `export_bundle` 带 code/ts/init/opt/demo **唯独不带 ref**；离线段逐轮 job 由
  `plan_run._run_iteration` 本地合成（`run_job("", "", …)`；hub 上没有这份 job）⇒ 内容寻址
  未命中 = 向空 base_url 发 GET，重试只是在刷同一条必然失败。
- **决定**：① 两处孪生 `_read_body`（`remote/tailscale_boot.py`、`remote/http.py`）在 EOF 处
  比对「已收 vs Content-Length」，不足即按传输失败抛（引导期 `BootBodyError` 进同一次 fetch 的
  内层换连接重试；worker 侧带正文 `TimeoutError` 进退避重试）。② ref 与 demo 同规进离线链：
  `export_bundle` 带 `ref_weights.json`（`OPTIONAL_PARTS` + README + `blob.ref` sha 对账），
  新增 `plan_handoff._seed_ref_blob_cache`（启动期种子进 `blob_cache/<ref_sha>`，候选 = 产物目录
  `ref_weights.json` → job 目录 `blob.ref`；缺件**启动期响亮拒收**、一轮都不跑），`plan_run` /
  `run_loop` 门面与分片表 18→19 同步。
- **被否决**：① 离线段给 `run_job` 传 hub_url 让 ref 联网下载——run 模式 hub 上没有这份合成
  job（下载通道不存在），且违反「全离线不依赖网络」；② 只在 `read_pack_index` 前加 zip 校验
  兜住——语义上「传了半截」是传输失败，该在传输层重试，且 worker 侧下载的 payload/code/blob
  同病（孪生）；③ 给 export 改回 `slim=False` 内联 ref——放弃 opt-blob-diet 的内容寻址账且包更大。
- **运维口径**：已导出的旧包（没有 ref 件）会被收紧后的启动期门**直接拒收**；x20-adv 三腿上
  云机前先在控制台**重导任务包**（job 目录 `blob.ref` 还在，重导即自动带上）。
- **门槛**：nn python gate 绿（**3592 pass/7 skip，54s**，含 e2e；对照上一条 3586 → +6 = 本次新增用例）。
- **指针**：全文 `docs/nn/remote-transport.md` §58。

### §2026-10-04-goalnn-offline-eval-backfill（2026-10-04，离线课：云机没回传 eval 时 hub 端用 LAN 集群补评）
> 决策 `DECISIONS.md` §2026-10-04-goalnn-offline-eval-backfill。归档 2026-10-11（第二轮瘦身）。

- **背景**：云机 A 层 eval 可关（`eval_on_cloud`）⇒ 整段回传期间零读数，日常评估点与收官轮没人评。
  用户口径：评估点 N 的权重回传后等 +3 轮仍无读数 ⇒ hub 补评；课程收官轮若需评估也执行。
- **备选与否决**：① hub/python 直接触发 —— 否，hub 是 L4 对端（同层禁 import trainer），也没有
  spawn/互斥/日志持有者；② 无宽限立即评 —— 否，云机自己的 eval 可能还在路上，重复烧 LAN 算力；
  ③ 在 TS 重算训练侧评估判据 —— 否，只读课程配置 / 回传产物 / eval 账本三个事实源，不发明第二条口径。
- **决定**：新 `dashboard/src/server/offline-eval-backfill.ts`（纯选择 + 增量账本索引 + 编排）；
  +3 宽限 = 该 run `max(its) >= N+3`；收官 = `end_it_reached` 时最后一个评估点
  （`floor(it_end/eval_every)*eval_every`）缺读数立即补；动作复用唯一启动点 `launchEvalA`
  （LAN 节点 + 本机份额）；`(iter, wver16)` summary 幂等 + 失败指数退避（10min→2h）+ 单槽串行；
  `server.ts` 60s ticker（`unref`）+ 启动一拍；`api/overview.ts` 的 `/admin/offline` 探测补
  `offlineResults`（同一次应答，零新增网络）；逃生阀 `BCITY_NO_OFFLINE_EVAL_BACKFILL`。
- **违反后果**：去掉宽限 ⇒ 云机 eval 在途时重复评估；绕过账本去重 ⇒ 双写 eval_log / 读数竞争；
  另造评估链 ⇒ 语料与去重口径出现第二事实源。
- **指针**：全文 `docs/nn/console.md` §28 · plan `plan/offline-eval-backfill.plan.md`。


**家族 C — 课程封存**

### §2026-09-26-course-archive-compress（2026-09-26，课程封存默认 gzip：重开 O3「不压缩」）
> 决策 `DECISIONS.md` §2026-09-26-course-archive-compress。归档 2026-10-11（第二轮瘦身）。

**来历**：`plan/course-archive.plan.md §8-O3` 原裁决「不压缩」，理由是「单课 ≤80 MB 收益小、
且会破坏 `eval_log.jsonl` 可直接读」。同日 E0 基线实测 13 门已停课的保留集（L0）合计
**334 MB**（其中 `eval_log.jsonl` 单门 16–30 MB），用户 2026-09-26 指令重开该裁决。

**决定**：
① **默认 gzip（level 6）逐件压缩 L0 文本件**（`*.jsonl` / `*.json` / `.console.log` / settle 行）；
实测 `eval_log.jsonl` 10.5–11.7×、`judge/backtest` 10.0×、`dist-agent-meta` 11.6×、
`training_log` 8.9× ⇒ 334 MB → **≈50 MB**。
② **不压**四类：`archive-manifest.json` 与 `ARCHIVE.md`（控制台 S3「只读 manifest、不扫盘」
必须零解压成本）、L3 保留的 `.npy` shards（dense 数组 + BC 复算要直接 mmap）、
`ppo_ckpt_remote.tar`（实测仅 1.4×，白搭一层）。
③ `--codec xz` **可选**，固定 **preset 3**（依 `remote-transport.md §B6`：preset 3→6 已量、
不采用）；`--no-compress` 为逃生舱（一次性排障要直接 grep）。
④ manifest 的 `sha256` 一律算**解压后的原字节**，另记 `codec` / `bytes_raw` / `bytes_stored`
——否则换机/换级别重压 ⇒ sha 变，⑤校验仪式失效。
⑤ `tools/course_compare.py` **透明读 `.gz`**（照 `remote/protocol.py` 的 gzip 魔数判别先例）；
G5 断言由「逐行逐字段一致」升为「**解压后逐字节一致**」（更强且更好测）。
⑥ 封存目录形态 = `<课>/eval_log.jsonl.gz` 等（原名 + `.gz`，逐件、不打包）。

**被否决**：**zstd**（新依赖，§5 要求先论证；仓库既有惯例就是 stdlib gzip）；
**xz preset 6**（`remote-transport §B6` 已量，体积仅 −2.6…−3.0%）；
**压整包含 manifest**（控制台列封存课要逐课解压 gz，违背 S3「不扫盘」初衷）；
**整目录打一个 tar.gz**（丢「一件一文件」的 manifest 模型，也丢单件 sha 可验）。

**违反后果**：sha 算在压缩字节上 ⇒ 换机重压即校验失败，「建→校验→删」的顺序保证被架空；
压 manifest ⇒ 控制台每次列封存课都要解压。

**落点**：`nn-training/rl/course_archive.py`（未建，E1+ 实现）、`nn-training/tools/course_compare.py`
（未建，E5）；裁决正文同步进 `plan/course-archive.plan.md §8-O3`，基线数 `docs/nn/course-archive.md §1`。

**边界**：这是一条**便利 vs 体积**的裁决，**不是 G1 的杠杆** —— 封存后 `tmp/` 地板 10.0 GB 里
L0 只占 0.3 GB（3%），压到 0.05 GB 只把地板降到 9.75 GB。`tmp/ ≤ 1 GB` 的瓶颈是
在训课 9.0 GB 与非课程 0.70 GB（E0 基线），别拿压缩当空间问题的答案。

### §2026-09-26-course-archive-guard-and-startpoint（2026-09-26：封存硬闸补第二道新鲜度 + 起点 sha 可验）
> 决策 `DECISIONS.md` §2026-09-26-course-archive-guard-and-startpoint。归档 2026-10-11（第二轮瘦身）。

**来历**：2026-09-26 外部评审用真模块探针实测两处实现稿缺陷
（`plan/course-archive.plan.md`）：① `course_guard` 首句 `if not marker.exists(): return ""`
⇒ **无 marker 时新鲜度整条失效**；② manifest `keys` 只认 `L0'-opt-key`（offline 族），
A/B 形态的 `it<N>/ppo_ckpt_remote.tar` 走 `L0-ckpt-key` ⇒ 多数课 `weights[]` 恒空、
`ARCHIVE.md` 标签（「opt/ckpt」）与实际不符。另有一处规格偏差未记：`weights[]` 只有目录级
glob 提示，没有 sha256/bytes（G4-① 明写「sha 可验」）。

**决定**：
① **新鲜度升为与 marker 无关的第二道闸**：目录新鲜（不论有无 marker）默认拒绝封存；
`--force` 只越「陈旧 marker」与「无 marker 的新鲜目录」，**不越「新鲜 marker」**。
来历：停课动作 = 删 marker 但**不杀循环**（`stopCourse` 注释自己承认云机上那份只能由操作员
在云机侧停）⇒ 正规流程「先停课 → 再封存」正好落在「无 marker 但仍在写」的窗口，旧实现会把
**撕裂的树**搬进档案再 `rmtree` 活体（⑤ 的 sha 链只证「拷贝保真」，证不了「源已静止」）。
② **关键轮 = opt ∪ ckpt 两族并集**（`_KEY_REASONS`）；`ARCHIVE.md` 标签与实际一致。
③ **`weights[]` 起点「sha 可验」落地**：解析到具体归档件 ⇒ 记实际 `path` + `sha256`/`bytes`；
解析不到 ⇒ 退化为目录级 glob 提示且**不带** sha（绝不编造哈希）。
④ **控制台起点选择器落地**：`openCourse` 收 `seedFrom:{sourceCourse,it}`（**不收路径**，服务端按
manifest 自解析并校验落在权重归档内）；解析不到响亮拒绝（绝不退回 BC 播种）。

**被否决**：修正 ①时把「无 marker」一律放行到 `--force` 才做（会让正规流程必须先 `--force`，
把逃生阀变成必经步）；起点「让客户端传路径」（可被篡改的写面）；找不到归档件时退回 BC
（静默拿错起点，与 §384 同类错）；把 sha 记在 glob 提示上（假哈希）。

**违反后果**：放行新鲜无 marker 目录 ⇒ 搬到撕裂的树 + 删活体（不可逆）；只认 opt 族 ⇒
A/B 课起点入口失效；编造 sha ⇒ 校验仪式变假。

**落点**：`nn-training/rl/course_archive.py`（guard / `_KEY_REASONS` / `resolve_archived_weight`）、
`dashboard/src/stack/courses.ts::resolveArchivedSeedPath`、
`dashboard/src/server/actions/course-lifecycle.ts`、`dashboard/src/web/app/panels/OpenCourseModal.tsx`；
正文同步进 `plan/course-archive.plan.md §1.3-1 / §3.5 / §3.6`。


**家族 D — hub 回灌 / 模式切换 / 离线接管**

### §2026-09-26-hub-mode-restore-enabled-only（2026-09-26，用户报障：起 hub/trainer 等很久——回灌把停掉的历史课逐课重试）
> 决策 `DECISIONS.md` §2026-09-26-hub-mode-restore-enabled-only。归档 2026-10-11（第二轮瘦身）。

**症状**：控制台首页点「启动服务进程」，停在 `hubServer` 那一步几十秒；回执刷出一串
`失败 x20-clutch: 需要合法 course（[]）与 mode(...)`、`x20-demo-mix`、`x20-dodge-l1` …（真机 11 门）。

**根因（代码实锤，非「扫盘慢」）**：`courseModes` 是**只增**意图表（开课 / 停课 / 热切都往里写），
停在 `tmp/` 下的历史课永久留着一份意图；而 `restoreCourseModes`（起 hub 回灌，挂在
`startComponent('hubServer')` 的**两个分支**上、同步 await）**逐条** 推全部意图。hub 的认课判据是
**开课标记**（`remote/hub/queue_discover.py::_course_dir_live` / `_serves_course` 都要求
`training-enabled.txt`）⇒ 停掉的课按设计**必回 400**，于是每门课都白烧整段有界重试
（`pushModeWithRetry`：3 次首试 + 2×2s ≈ **4s/门**，串行）。11 门 ≈ **44s** 纯 sleep。
实盘核对：`tmp/*/training-enabled.txt` 存在的两门（`x20-dodge-l3d2`/`x20-steady-cont`）回灌成功，
其余 11 门全失败——与报障日志一一对应。

**决定**：`restoreCourseModes` **只回灌已开课的课程**（判据 = 开课标记
`stack/courses.ts::courseEnabled`，与 hub 同源）。未开课的课进 `skipped`（**不是失败**）：
意图一个字不丢（仍在 `courseModes` 里），摘要如实写「跳过 N 门未开课（意图保留，开课即下发）」，
真正开课时 `openCourse` 按弹窗模式重新下发。

**落地**：判据从 `server/actions/course-lifecycle.ts` 搬到 `stack/courses.ts`（该文件本就是
仓库里「课程域共享判据、不断环」的家：`course-lifecycle` 已 import `course-mode`，回灌反向
import 会成环）；`course-mode.ts`（gate + `RestoreResult.skipped`）· `state-view.ts` 改 import 口 ·
`course-lifecycle.ts` 改 import；回归 `tests/course-mode.test.ts`（+2：未开课 ⇒ 零 POST 零重试、
跳过如实上摘要不算失败；既有 5 例补开课标记）。

**备选与否决**：① 只把回灌改成并行（`Promise.all`）——否，省掉串行 sleep 但**仍**白打 33 次
POST、仍刷一串假「失败」，根因（推了必被拒的课）没治；② 缩短重试窗口 / 去掉重试——否，
那次有界重试是 2026-09-23 真机事故（新开课 hub 还没扫到）的解药，不能为省时间砍掉；
③ 停课时删掉意图项——否，丢记录且 `stopCourse` 的 hub 置离线要写它；
④ 起 hub 时先 `GET /admin/courses` 取 hub 课程表再筛——否，又把「发现时序」引回回灌路径
（`docs/nn/remote-transport.md §36` 的坑）。

**违反后果**：任何「回灌按意图表全量推」的写法都会随历史课积累线性变慢（且刷假失败）；
任何把回灌判据换成「hub 课程表」的写法会把发现时序竞态引回来。全文 →
`docs/nn/console.md §15`。

### §2026-10-03-goalnn-auto-offline-handoff（2026-10-03，离线盘 claim 即接管：一拖一闸 + 派发状态落盘 + 三态意图表）
> 决策 `DECISIONS.md` §2026-10-03-goalnn-auto-offline-handoff。归档 2026-10-11（第二轮瘦身）。

- **背景**：Kaggle TPU 排队数小时，开课时无法预判「该不该离线」；「开课时指定离线/在线」只能事后手切，
  而离线课程在 TPU 上优势极大。用户 2026-10-02 口径 U1-U6（plan/auto-offline-handoff，评审两轮 bf/hy）。
- **决定**：① 触发点在 **claim**（不是「盘上线」）：清单一律对未 pin 的在训课开放且**允许无包**；
  claim 无包 = 翻 mode + 控制台反向调用（`/api/autoOfflineHandoff`）导包 + 409；云机侧
  `claim_course` 返回值升级为 `(token, reason)`，中间态（`busy`/`pending_export`/`completed`/
  `not_offline`）本拍不跑、不耗 idle 预算，到上界就本会话放弃。② U2「一拖一」做成 **hub 侧不变量**
  （活租约 ∪ 交接窗口都占闸；release 后自动解除）。③ 派发状态（mode/pin/claim 记账/完成锚）落
  `<课>/offline-dispatch.json`，重启**优先于启动参数**（数据损坏防线）。④ 控制台意图表**三态**
  （unset/online/offline）：开课未选模式不推不落意图；人的开关 = `pin=1`；新增「交还自动」
  （`mode=online&pin=0` + 删意图）。⑤ `eval_on_cloud` 默认 true（ipynb + runtime 两处同值）。
  ⑥ 完成态锚在**包 sha**（重导即自动解封，不新增状态机）。
- **被否决**：控制台每轮常驻导包（包体积大 + `plan_sha` 每轮变 = 每次都在制造 404 窗口）；TS 侧写
  `run_complete`（python 是账本唯一写者，TS 复刻 = 第二个实现源）；「人工切回在线 = pin online」
  （等于该课永久退出自动逻辑，与 U1「TPU 一上线就能接续」冲突）；检测到盘上线即全切（会收走全部本机
  采样，且 `recent_n` 在长段期间衰减 ⇒ 双跑）；把自动逻辑放进 hub 调度（`offline_tasks` 仍是零副作用读面）。
- **落点**：`nn-training/hub/{queue,queue_scope,queue_offline,queue_peer,offline,admin,task_pack}.py` ·
  `nn-training/remote/offline_boot.py` · `nn-training/ipynb/battle.offline.ipynb` ·
  `dashboard/src/server/actions/{course-mode,console-state,course-lifecycle}.ts` ·
  `dashboard/src/server/api/route.ts` · `dashboard/src/stack/hub-admin.ts` · 测试
  `nn-training/tests/hub/test_auto_handoff.py`（新建，22 例）· `tests/common/test_offline_task_queue.py` ·
  `tests/remote/test_offline_notebook.py` · `tests/remote/test_offline_eval_wiring.py` ·
  `dashboard/tests/{course-mode,course-lifecycle}.test.ts`。
- **门槛如实**：T0（`switch-mode-drops-jobs` 撤单）/ T6（跑满灰横幅走导入链）/ T3 的面板接线（「交还
  自动」按钮）/ T8 的控制台告警渲染 **未落地**；plan 文档（未跟踪）已按 2026-10-03 实况标注。
- **指针**：全文 `docs/nn/remote-transport.md` §56 · plan `plan/auto-offline-handoff.plan.md`（§7a 评审处置）。

### §2026-10-03-goalnn-auto-offline-handoff-t6（2026-10-03，T6 完成态链 + T3 面板钮 + T8 告警渲染落地）
> 决策 `DECISIONS.md` §2026-10-03-goalnn-auto-offline-handoff-t6。归档 2026-10-11（第二轮瘦身）。

- **背景**：`§2026-10-03-goalnn-auto-offline-handoff` 门槛如实记了四处未落地；本轮除 T0 外全部落地。
- **决定**：
  ① **T6 判决在控制台、落账在 python**：`end_it_reached` 由云机自报（`plan_run._end_it_reached`：
     `complete`/`noop` ∧ `it_end >= plan.end_it`；`max_iters` 截断不算）；hub 字段白名单 + 联动
     `note_offline_completed`（该包 completed ⇒ 不可再领，重导 sha 变自动解封——此前它是死代码）；
     `/admin/offline.results[课][run_id]` 按 run 带出；控制台在导入那一步按「run_id 对齐 ∧
     `end_it_reached` ∧ **末轮号一致**」转交 python **第二趟** `deliver_zip --end-it-reached --run-id …`
     （不重新解包）落 `run_complete` ⇒ 现成灰横幅读面直接亮。**半段导入不亮横幅**；TS 侧无账本写入。
  ② **T3 面板**：矩阵 / 课程管理离线行加「交还自动池」钮（`unsetCourseMode`），与「切换成在线」
     （`pin=1` 永久固定）**文案分开**。
  ③ **T8 控制台**：告警坞渲染 `/admin/offline.stalled`（`pending-export` 红 / `running-stale` 橙），
     文案点名三条出路并自带「交还自动池」动作；hub 不可达/旧版 = `null`（不可知 ≠ 没停）。
- **被否决**：① 一趟导入里转交（run_id 在解包前不可知 ⇒ 只能两趟）；② TS 直接写 `run_complete`
  账本（python 是唯一写者；`server-api-task-bundle` 源码守卫钉住）；③ 转交只对 run_id + 跑满、
  不校末轮号（同一 run 的旧半包会被误亮横幅）；④ stalled 自动切回在线（U3 明令不许自动回退，
  只出告警 + 人来按）。
- **落点**：`nn-training/{hub/{store_offline,queue_resume,offline,admin}.py, remote/{deliver_zip,offline_deliver,plan_handoff,plan_run}.py}` ·
  `dashboard/src/{server/{api/overview,bundles/import},stack/hub-admin,web/{view/{course-overview,alerts},app/{app.tsx,panels/{CourseMatrix,CourseAdmin}}.tsx}}` ·
  回归 `nn-training/tests/{hub/test_auto_handoff.py（24 例）,remote/{test_deliver_zip,test_offline_deliver,test_offline_deliver_async}.py}` ·
  `dashboard/tests/{server-api-task-bundle,web-alert-dock,web-app-coursematrix,train-mode-offline}.test.ts`。
- **门槛**：`bun run check` 绿（2357 pass/3 skip）· nn python gate 绿（ruff+mypy+pytest 3568 pass/7 skip）·
  dashboard 全量 1303 pass。**仍未落地：T0**（`switch-mode-drops-jobs` 撤单；T0a 落点重定位已确认）。
- **指针**：全文 `docs/nn/remote-transport.md` §56（2026-10-03 补段）· plan `plan/auto-offline-handoff.plan.md`。

### §2026-10-03-goalnn-switch-mode-drops-jobs（2026-10-03，切模式撤单落地：复用 `job_cancelled` 账本事件 + 只撤没被领的）
> 决策 `DECISIONS.md` §2026-10-03-goalnn-switch-mode-drops-jobs。归档 2026-10-11（第二轮瘦身）。

- **背景**：`plan/auto-offline-handoff` 的 T0（唯一未落地项）= 落地 `plan/switch-mode-drops-jobs`：
  切「在线/离线」= 上一个模式留在队列里的 job 该作废。原始触发是 2026-09-25 报障「x20-dodge-l1 离线
  跑到 it43，切成在线后云机仍在节点跑 rollout」（离线时期发布的整段 job 躺队列里被补做）。
- **决定**：
  ① **落点重定位（T0a 的实质结论）**：原 plan §3 改点 2 钉 `remote/plan_run.py::run_plan_job`，但它
     **今天零生产调用者**——`kind=run`（整段 job）2026-09-25 双端退役（发布端 `loop_remote_job.py`
     当场 `SystemExit` / worker 端 `worker.py` 响亮 `ProtocolError`），`tests/remote/test_plan_run_split.py`
     有机器断言「worker 里不得再出现这个名字」。⇒ 按原文落点做 = 给死代码加功能，改走**既有**
     `job_cancelled` 账本事件（读面 `claimable_job_ids` 早已把它当终态剔除；写面此前只有训练侧的
     `remote/hub_client.py::cancel_stale_jobs`，按 `it <= 当前` 清自己的滞后项，管不到模式翻转）。
  ② **只管没领的**（用户 2026-10-03 裁决，逐字：「不管在算的，只管没领的」）：
     `_JobStore.cancel_unsettled_jobs()` 只对 `claimable_job_ids()` 里**未被认领**的 job 写
     `job_cancelled` + `_drop_commitment_locked`（撕承诺 + bump epoch ⇒ 拿作废前 epoch 来的认领被
     判 `demoted`）+ 进程内 `_cancelled` set（挡「拿作废前 peek 到的 jid 硬领」的秒级窗口）；
     有活租约 / 在 `_computing` 的**不撤**——撤销在飞 job 属于轮边界强杀，本 plan 不做。
  ③ **claim 自动翻模式也撤**（裁决 Q2）：`begin_auto_handoff`（无包腿）/ `note_claim`（有包腿）与人的
     开关共用同一条切模式链，不只挂在 `&drop_jobs=1` 上（`auto-offline-handoff` §4 的口径）。
  ④ **只有人的动作带参数**：`POST /admin/courses?...&pin=1&drop_jobs=1`；控制台只有那颗开关带它
     （`setCourseMode` → `pushCourseMode(..., { dropJobs: true })`）。**开课/停课/回灌一律不带** ⇒
     「停课队列与账本一个字不动」的既有契约（`course-lifecycle.ts`）逐字不变。
  ⑤ 撤单失败**不回滚** mode（那会做成「切了但没切」），只响亮记一笔；残留由可领池按账本重算兜。
- **被否决**：① 按原 plan 在 `run_plan_job` 里加 `/jobs/state` 查询（死代码，加了不生效）；
  ② 新建内存 `_dropped` 表（原 plan 裁决 4 的口径）——账本 `job_cancelled` 读面已存在且落盘持久，
  新建表 = 第二个事实源；③ 撤销在飞 job（轮边界强杀，本轮不做）；④ `GET /jobs/{id}/status` 加
  `dropped` 位 + 云机取消监视器（= 「在飞也撤」方案的一半，随 ③ 一并搁置；既有 cancel 通道
  `remote/job_lifecycle.py::start_cancel_watcher` 只认 `landed`，未动）。
- **落点**：`nn-training/hub/{store_ledger,store_leases,queue_offline,queue_peer,admin}.py` ·
  `dashboard/src/{stack/hub-admin.ts,server/actions/course-mode.ts}` ·
  回归 `nn-training/tests/hub/test_auto_handoff.py`（+4 例：撤未认领 / 在飞不撤 / 不带参数则队列不动 /
  claim 自动翻模式也撤 / 作废两道闸）· `dashboard/tests/course-mode.test.ts`（+1 例）·
  **端到端** `nn-training/e2e/test_auto_handoff_e2e.py`（新，5 例：全链 / U2 一拖一 / T8 stalled /
  T0 撤单 / 云机腿中间态；真 hub 子进程 + 真 HTTP + 假控制台）。
- **门槛**：`bash tools/githook/nn-python-gate.sh` 绿 + `cd dashboard && bun run typecheck && bun run test` 绿
  （按本仓纪律由用户终端复跑）。
- **指针**：全文 `docs/nn/remote-transport.md` §57 · plan `plan/switch-mode-drops-jobs.plan.md`（未跟踪）
  · `plan/auto-offline-handoff.plan.md` §4 T0。

### §2026-10-03-goalnn-offline-seize（2026-10-03，用户裁决：pin 不再拦离线盘——离线优先、没有就抢第一个在训在线课）
> 决策 `DECISIONS.md` §2026-10-03-goalnn-offline-seize。归档 2026-10-11（第二轮瘦身）。

- **背景（报障）**：用户把三门在训课（x20-adv-{encl,hurt,acc}）手动设成 online（pin=1）后，
  Colab 离线云机 `GET /offline/tasks` 持续 0 条（`plan/auto-offline-handoff` 的 P0-3 判据：
  pin online ⇒ 不进候选面）。用户裁决（逐字）：「offline 云机，不管什么时候上线接活，优先取
  当时就绪的离线课程；如果没有离线课程但是有在线课程在训练，则抢占第一个在线课程，hub 将其改为
  离线；领到的课程训练完成后，再次开启接活循环！」。并明令：不要人操作课程模式，改代码 + e2e。
- **决定**：
  ① **pin 语义坍缩**：`auto_eligible` 去掉 pin 项（在表 ∧ 开课标记在）——pin 仍落盘/重启不丢，
     但**不再拦离线盘**；唯一 opt-out = **停课**（删 `training-enabled.txt`）。副产物：pin 的
     课缺包不再 404，改走 `_claim_without_pack`→`begin_auto_handoff`（翻模式 + 触发控制台导包）。
  ② **清单行新增两字段**（零副作用读面不变）：`seize` = 表内在训 ∧ 在线 ∧ 未跑满（completed 不
     进 seize —— 二轮 P1-1 的同一理由；busy/无主**不**滤：云机抢到 busy 行会拿 409 `busy` 等
     下一拍，比「空队列」更准确、不烧 `idle_wait_sec`，plan §9 P2-4 的多盘轮流 drain 顺带解决）
     + `open_time`（开课时间 = T4 的排序 SSOT，读不到 ⇒ `+inf` 排最后）。
  ③ **云机两层选择**（`resolve_courses`）：`claimable ∧ ¬seize` 整批优先（离线就绪）；没有 ⇒ 从
     `seize` 行取 `open_time` 最小的一门（tie 用课名）**只抢一个**；两路共用 `skip`/`served` 过滤。
     老 hub（无 `seize` 字段）⇒ 全行按离线算，退回旧口径逐字不变。
  ④ **循环复用既有 drain**：claim 翻模式（`note_claim`/`begin_auto_handoff` 已接好）→ 跑完 →
     回 `_run_auto` 顶端再 resolve ⇒「跑完再次开启接活循环」零新代码；blockers 不占 idle 预算的
     既有语义不动。
- **被否决**：① 云机按清单顺序取「第一门」（hub 排序含状态名次，`no_pack` 自动课会顶到 `ready`
  前）；② completed 留在 seize 里让云机自己跳过（要解析 `state`/`reason` 文案 = 第二事实源）；
  ③ busy 行滤出 seize（会把「别的盘在跑」误判成空队列、烧 idle 预算）；④ 由 hub 端定期翻模式
  （翻模式必须发生在真的有盘领走它的那一刻——claim 是唯一触发点）。
- **落点**：`nn-training/{hub/{queue_offline,offline}.py, remote/offline_boot.py}` ·
  `dashboard/src/{stack/hub-admin.ts,server/actions/course-mode.ts,web/app/panels/CourseAdmin.tsx}`
  （三处「离线盘永不自取」注释更正）· 回归 `nn-training/tests/{hub/test_auto_handoff.py,
  common/test_offline_task_queue.py}` · **端到端** `nn-training/e2e/test_auto_handoff_e2e.py`
  （+2 例：离线优先 / 抢占全循环 seen==[离线课, 在线1, 在线2] 且逐门翻 offline）。
- **门槛**：nn python gate 绿（**3599 pass/7 skip**，ruff+mypy 干净）· `bun run check` 绿
  （**2365 pass/0 fail**；本机沙箱 shell 的裸 `bash` 解析到 WSL shim ⇒ `node-upgrade` 真子进程
  用例假红，PATH 前置 `C:\Program Files\Git\bin` 后全绿——环境假红，非回归）· dashboard
  `typecheck` + 全量 **1312 pass/0 fail** + 三份 bundle `all bundles ok`。
- **指针**：全文 `docs/nn/remote-transport.md` §59 · plan `plan/auto-offline-handoff.plan.md`
  （未跟踪；§3.2 pin 语义已按其顶部裁决注作废）。

### §2026-10-05-goalnn-offline-online-status-switch（2026-10-05，用户报障×2：手动切在线不稳定 / 云机掉线后课程永久停摆）
> 决策 `DECISIONS.md` §2026-10-05-goalnn-offline-online-status-switch。归档 2026-10-11（第二轮瘦身）。

- **背景**：报障一「切成在线不稳定」= pin 语义在 §2026-10-03-goalnn-offline-seize 坍缩后「我要在线」没有表达（切了被抢回）+ 撤单即时闸不认账本复活 + 本机腿把离线等待当收官；
  报障二「课程永久停摆」= 死租约冻结全池 / 无包腿烧满 `give_up` 后被新盘 skip / 导包窗口无主也不释放。
  计划全文 `plan/offline-online-status-switch.plan.md`（六轮评审修订版）。
- **决定（行为变更 21 条，摘要）**：① `pinned ∧ mode=online` 重新获得阻止力（离线盘不可 claim/seize/翻模式 = `pinned_online`）；
  ② 切在线/交还自动撤销离线租约（墓碑 + 心跳 409 `revoked`）；③ 离线租约失联早收（静默 180s 自动可接管）与 busy 活性口径
  （stale/revoked/expired 不算忙；窗口锚 `claimed_at`，停滞告警仍锚 `flipped_at`）；④ 切在线不撤单 + `_cancelled` 按**账本净态**
  对账（生产写者 = `remote/hub_client.publish_job`）；⑤ 训练侧离线 = 等待（不写假 `run_complete`），复原前提 `--rollout-src auto`
  ∧ 删 `run_iters`，显式 run/node 声明不支持复原；⑥ 发现/开课同步 `parked`；⑦ 再发布 = 复活按净态落账本；
  ⑧ 冷课读盘派生 authority（读失败退缺省不 500）；⑨ `pinned_online` 回传不推进活动权重 ∧ 段末盖章要求包身份相符；
  ⑩ 意图表 v2 `{mode,pinned}` + 回灌带 pin（旧裸串按 `pinned:false` 归一）；⑪ 停滞告警只静音 `pinned_online`；
  ⑫ 首页课态单一派生 `courseStatus`（pill/矩阵同源）；⑬ 读面失败保上一拍值 + `stale` 标注（窗口 = 1 TTL，超窗显示未知）；
  ⑭ 词切换滞回（只随派生值变化）；⑮ `lease_verdict` 的 `revoked` 不看身份（顺序 expired→revoked→mine→stale→foreign）；
  ⑯ authority 进 `/admin/queue` 每课行（读面不猜）；⑰ pinned 存量课先盘点（见下）；⑱ `auto_claimable` 加 stale/墓碑可领；
  ⑲ 导包触发账本换主/超窗即重置；⑳ `auto` 档额外要求 `course in _stores`（冷课无记录 = `pinned_offline`）；
  ㉑ `bc_ledger.inflight_jobs` 改净态折叠（复活 jid 不再被旧 `job_cancelled` 判「已收口」）。完整语义/状态转换表 → `docs/nn/remote-transport.md` §67。
- **§4.2 回摆理由（不是翻烧饼）**：2026-10-03 §59 坍缩 pin 的背景是「当时云机上线后任务清单持续 0 条，pin online 是唯一让课继续训的表达」；
  今天已有三态意图表 + 「交还自动」按钮，而用户报障正是「手动切在线不稳定」⇒ pin online 必须再成硬意图。
  回摆是**精准的一半**：pin offline 与 auto 抢占语义不动（开课未选模式 = 自动池，离线盘照抢）。
- **备选与否决**：① 只修租约失联不动 pin（报障一原样）；② 切在线时把课从 seize 候选临时摘 N 分钟（第三个事实源、问题延后）；
  ③ hub 后台 tick 扫死租约（本仓形状是「谁先看谁回收」）；④ `held` ⇒ 新 worker 自动 `takeover=1`（无活性依据的盲接管）；
  ⑤ 硬杀云机会话（无反向通道）；⑥ 离线租约照抄 job 侧「零心跳才早收」（云机心跳整段在跑、慢网误杀代价高）；
  ⑦ 竞态收尾改回 409（要撤回 `note_claim` 已写的字段 = 新增回滚路径，两种到达顺序终态等价）；
  ⑧ `lease_verdict` 加 token 按身份判 `revoked`（新主永远命中不了）；⑨ 冷课一律 `pinned_offline`（徽标打给从没人管的课）；
  ⑩ 再发布只清 `_cancelled` 内存 set（账本仍撤单，撒谎形状）。全表 → plan §8。
- **存量盘点（P1-7）**：2026-10-05 全仓 `offline-dispatch.json` 仅命中 pytest 临时目录（6 份 `pinned=true` 为测试瞬态物）；
  真课程目录零记录 ⇒ **无存量 pinned 课**，上线当天无课被 pin 回摆影响。
- **违反后果**：pin 再坍缩 ⇒「切成在线」语义不存在（切了随时被抢回）；stale/墓碑算忙 ⇒ 死盘冻结全池（报障二）；
  恢复按裸 `pinned` 判 ⇒ `pinned_offline` 告警被误静音或 busy 漏判；读面猜 authority / 失败清空 ⇒ 同屏两个 widget 各说一套或读面抖动换词。
- **落点**：`hub/{task_pack,queue_offline,offline,store_ledger,store_leases,store_offline,queue_scope,queue_peer,queue_observe}.py` ·
  `remote/offline_boot.py` · `trainer/{loop_runner,loop_lifecycle,loop_serve,loop_plan,loop_round_steps,loop_core,loop_transport}.py` ·
  `dashboard/src/server/actions/{course-mode,console-state}.ts` · `dashboard/src/server/api/{loop-queue,overview}.ts` ·
  `dashboard/src/web/view/{course-status.ts（新）,course-overview,loop-queue,course-matrix,alerts}.ts` · `dashboard/src/web/app/{app.tsx,panels/CourseMatrix.tsx}`。
- **指针**：全文（状态转换表 / 六态表 / F1–F6 / 兼容矩阵）→ `docs/nn/remote-transport.md` §67 · 控制台侧 → `docs/nn/console.md` §31 ·
  计划 → `plan/offline-online-status-switch.plan.md`。

### §2026-10-07-offline-busy-gate-anchor（2026-10-07，离线「一拖一」闸两次自锁：锚点换 episode 起点 + 只算池内的课）
> 决策 `DECISIONS.md` §2026-10-07-offline-busy-gate-anchor。归档 2026-10-11（第二轮瘦身）。

- **背景**：用户报「离线 worker 领不到 `x21-psh-k10`，设成离线/在线都没有用」。现场读数：k10 是
  `ready` + 有包（4.8MB）+ 无主，唯一拒因 = `busy: x21-psh-k5 正在交接（导包中）`（`_busy_locked`
  第二条腿）。而 k5 的 `offline-dispatch.json` = `claimed_offline:true / claimed_by:d1aad… /
  claimed_at:19:59:20`，`task-x21-psh-k5.zip` **不存在**：云机每 ~16s 重试一次 no-pack claim ⇒
  `hub/offline.py:513` → `begin_auto_handoff` → `queue_offline.py:866` **重写 `claimed_at=now`**
  ⇒「超窗 900s = 交接失败 ⇒ 不再占闸」这条**逃生门**被重试者自己永远推着走（重试者正是被卡住的
  那台机器）。第二根因独立且更硬：k5 已跑到 it151 > `iters=150`，而 `--export-bundle` 的导出分支
  只住在 `step_course_iter`（`trainer/loop_round_steps.py:264-271`），轮体在 `it > iters` 时
  **一次都不进** ⇒ 静默不打一篇「全离线导出」，只 `ALL DONE` + 收官 drain（一场 ~1 小时的逐检查点
  eval）⇒ 包永远不出现、闸永远被占。
- **决定**：三处，全是换判据、不加机制。① `_busy_locked` 的交接窗口锚从 `claimed_at` 换成**本次
  交接的起点 `flipped_at`**（`claimed_at` 只作缺键兜底）——`flipped_at` 只在首翻时写、重复 claim
  不刷新、切在线才清 ⇒ 一次交接最多占闸 `AUTO_HANDOFF_PENDING_SEC`；两个锚点时间轴仍分叉
  （`stall_verdict` 的 `pending-export` 照旧锚 `flipped_at`）。② 两条腿都改成「只算
  `is_runnable_offline` 的课」（原来是「只豁免 `pinned_online`」）：停课（标记已删 ⇒ `stopped`）与
  冷课 online 记录（`not_offline`）不可能再有合法交接，而它们的残留最清不掉（`stopCourse` 推的
  `mode=offline` 走 `pin=None` ⇒ `set_mode_pinned` 那条腿**有意**不清 claim 记账，`:789-791`）
  ⇒ 停课课不再把全池锁满一个窗口。③ `--export-bundle` 的**启动期**新增纯函数
  `trainer/loop_lifecycle.export_refusal`：`start_it > iters` ⇒ 响亮 `SystemExit`（裸 `[run_rl]`
  行，控制台 exit-watchdog 会把它当退出原因显示），不再静默退化成 drain。
- **否决与备选**：① 保留 `claimed_at` 锚 + 另加「episode 硬上限 `AUTO_HANDOFF_MAX_SEC`」——
  硬上限必然 ≤ 现场那条用例的 2000s，等于同一结果却多一个常量 + 一条判据（`dispatch.review-hy.md`
  刚警告过「别合并/增生常量」）；② 只在「导包触发账本 `give_up`（3 次）」时才释放闸——现场只烧到
  2 次（节流 600s）且随后 k5 被停课，**修不掉现场**；③ 改控制台 `stopCourse` 让它带 `pin=0`——
  治的是已被 ② 治好的症状（离线按钮本来就命中 `:789` 那条清键腿），多一条 TS 写面不值。
- **后果**：现网那台把 k10 锁住的窗口会在 `flipped_at + 900s` 自然打开（本次现场 = 2026-10-07
  20:14:20）；此后**停课 / 离线 / 交还自动**三条路都能一次动作立刻开闸。R2-d（「换主重试 ⇒ 窗口
  刷新」）到此作废——用例 `test_handoff_window_anchor_is_claimed_at` 按新契约重写为
  `..._is_flipped_at`，现场原型 = `test_busy_gate_window_anchors_the_handoff_start_not_retries`
  （旧码上红：`assert 409 == 200`）。
- **落点**：`nn-training/hub/queue_offline.py`（`_busy_locked` 判据 + 文档）·
  `nn-training/trainer/loop_lifecycle.py`（`export_refusal` + `run()` 启动期调用）·
  用例 `nn-training/tests/hub/test_auto_handoff.py`（新 2 条 + 重写 1 条）·
  `nn-training/tests/trainer/test_offline_leg_retired.py`（新 1 条）·
  全文 → `docs/nn/remote-transport.md` §71。


**家族 E — 租约 / 派发 / 节点自注册**

### §2026-09-24-job-identity-collision（2026-09-24，plan/job-identity-collision.plan.md）
> 决策 `DECISIONS.md` §2026-09-24-job-identity-collision。归档 2026-10-11（第二轮瘦身）。

**job 身份纳入课程维度，且归属唯一才认**。2026-09-24 用户报障「双课程并行，调度请求 409」，
根因是 `idempotency_key = (runId, it, init_weights_fp, data_fp)` **不含课程**：单 hub 多课程
（`--serve` 共享 trainer）下 `runId` 进程级共享、`data_fp` 只哈希 shard 元组（per-stage seed 与课程无关）、
`init_weights_fp` 同 warm-start、`it` 同轮 ⇒ 两门课发布出**同一个 `job_id`**；而 `course_of` 的
「取第一个匹配」在**读（`wait_job`→`/result`）写（claim/result）两条路径**上都生效 ⇒ 两个训练轮
读到**同一份结果**、各自落进自己的 `args.out`（静默污染 + 自持循环：污染让 `init_weights_fp`
持续相同 ⇒ 下一轮继续撞）。
**L1**：`idempotency_key = (runId, course_fp, it, init_weights_fp, data_fp)`。选 `course_fp`（jsonc 字节
sha256）而非课程名/hub 课程键 —— 它是 manifest 必填字段，且**同进程内恒定**（课程字节装载时冻结，
`args.course_frozen_bytes`）⇒ mid-run 编辑不换 id、不产生孤儿。**只做键分量，不做路由键**。
**L1'**：`course_of` 归属**唯一才认**（≥2 门课都持有 ⇒ `None`/404 + 一行歧义日志 + `/admin/queue`
的 `ambiguous_jids`），歧义**绝不**进 `_locate_cache`。原「取第一个匹配」正是事故的静默通道；
代价是「响亮失败」（404/等到超时），收益是「绝不污染」—— 方向刻意如此。
**L3**：发布端守卫 `protocol.collision_rows`，判据 = 「**完整幂等键**相同 且 落在**别的 store**」
⇒ 拒发，位置在 `job_id` 算完之后、**任何写盘之前**（连 `.extra_tmp` 都不建）。它是哨兵（正常发布
撞不出来），拦手写 manifest / 回灌历史 job / 跨 hub 搬目录。
**L4**：409 不再被 worker 读成「hub 异常」；worker 打 `reason`+jid，hub 侧对每次 claim/result 拒绝
留一行（`(jid,status)` 60s 节流）。
**被否决**：① 给 17 个 job 作用域端点加 `course` 形参的逐端点迁移（L1 后 id 已按 store 唯一、
L1' 已堵死静默通道 ⇒ 不值得半套迁移的第二事实源风险；重开条件 = 出现新碰撞源或需同 id 跨课程共存）；
② 守卫判据用「四分量相同且 `course_fp` 不同」（那正是本事故的配置，L1 之后**合法**，会拒掉已修好的
场景）；③ 用 hub 课程键（目录名/stem）当键分量（要新 manifest 字段 + 第二个派生点，违反判据唯一）；
④ `course_fp` 纳入 `data_fp`（改所有 `data_fp` ⇒ 波及 D12 验收/离线包，另起 plan）；
⑤ `job_seed` 纳入课程（换数值，与修复分开裁）。
**违反后果**：再出现「两门课共享一个 job 身份」⇒ 权重互串且**静默**（三重校验天然通过）；
把归属歧义「猜一个」⇒ 直接回到本事故的通道。
—— 全文（现场五条实测 / 三层决定 / 判据表 / E0 成本 / 迁移）→ `docs/nn/remote-transport.md §38`

### §2026-09-25-goalnn-prefetch-p0-not-preempt — 抢占权专属 P1：控制面只让路 + P2 补齐开工门禁 + 挤走不占重试预算（plan/bulk-p2-preempt-fix）
> 决策 `DECISIONS.md` §2026-09-25-goalnn-prefetch-p0-not-preempt。归档 2026-10-11（第二轮瘦身）。

**背景**：2026-09-24 现场（x20-dodge-l1 / x20-dodge-l3 双课程 + 单云 worker）：**预取零命中**，每个 job 都刷
`定期预取被高优 bulk 挤走 → 重试次数用完，放弃这份提前量`，且**每条** payload 下载都带
`reroll=1(wasted 0.25MB)`。四条根因（全文读数与算术自证 → `docs/nn/remote-transport.md` §50）：
① `control()` 里 `if self._holding: self._preempt_at = self._holding` ⇒ **任何**控制面请求都置抢占标记，
而 job 期间常驻的取消环每 1.5s 一个 `/jobs/{id}/status` ⇒ P2 每读完一个 256KB 分片就被打断一次 ⇒
3 次 attempt 上限 ≈1.5MB < 3.4MB payload，**数学上永远传不完**；② `_control_waiting` 只写不读且没有
`_p1_waiting` ⇒ 被挤走后 P2 立刻回抢 ⇒ 关键下载排队 17.6s；③ 让路时间污染首块速率探针
（256KB/5s ≈ 51KB/s 恒低于 `WIRE_MIN_RATE=80KB/s`）⇒ 每次下载假性重抽；④ 抢占作废字节不入账
⇒ 预取成本恒等于 0。

**决定（后来者极容易做错，故入册）**
① **抢占权专属 P1**：控制面（P0）**只让 bulk 让路、永不抢占**。取消环每 1.5s 一个包是**常态**，
一个常态事件不该有权丢掉别人的半截；P0 怕的是被大 body 拖到分钟级，而那由 `pause_if_needed`
（分片间隙暂停，预算 ≤5s/次）解决。**不要再把「P0 能抢占」加回来**去换 p0 延迟（见「被否决」）。
② **P2 开工门禁**：`slot()` 的 P2 分支加两条否决 —— 此刻有 P1 在等（`_p1_waiting`）或有控制面在途
（`_control_waiting`）就不许新开工。口径是「**此刻**」而不是「最近」（取消环 1.5s 一个包，要求
「最近无控制面」= P2 永远开不了工）。**P1 不受这道门禁**（否则两个 P1 互等）。
③ **被挤走不占重试预算**：P2 的 `BulkPreemptError` 走独立预算 `WIRE_PREEMPT_MAX=6`（`_get_with_retry`
因此是**外层 while + 内层 for**，`WireSlowError` 仍在内层消耗 `attempts`）；**上限用完抛的仍是
`BulkPreemptError`**（不是 `RetryableError`）—— 挤走不是失败，`_prefetch_fill` 只吞前者。
④ **速率判据用净值**：`elapsed_net = 墙钟 − Σ(pace() 返回的让路秒)`；`total_timeout` 与进度行
**仍按墙钟**（它们回答的是「这份传了多久」，含暂停才诚实）。
⑤ **抢占作废字节入账**：`BulkPreemptError.bytes_read` → `_wire_note_preempt` → wire 行
`preempt=N(wasted X.XXMB)`（仅 N>0 打印），与日志里的「挤走」行数**恒等**（G4 的对账口径）。

**被否决**：保留 P0 抢占 + 把预取深度调小/关掉（`--prefetch-depth 0`）—— 那是**拿机制换读数**，
现场要的正是这份提前量能命中 · 取消环降频（1.5s → 更稀疏）—— 延迟判据 <20s 是硬需求，且它治不了
「P0 有抢占权」这个根因 · 只补 P2 门禁而不动抢占权（P2 仍会被每 1.5s 打断）· 抢占也做 HTTP Range
续传（双端改造，成本远高于本次收益）· 用 `time.sleep` 赌时序证明门禁（已改用 `_CountingEvent` 事件驱动）。

**违反后果**：把「P0 可抢占」加回来 ⇒ 多 MB 预取重新变成不可用（现场那屏日志一模一样）·
抢占计入 `attempts` ⇒ 三次被 P1 打断就把整份预取判死 · 耗尽时抛 `RetryableError` ⇒ 预取失败被
当成节点故障上报（违反「预取失败不是失败」）· 门禁用「最近 1.5s 内无控制面」⇒ P2 永久不开工 ·
让路算进速率 ⇒ 每次下载白扔一块（现场 100%）。
—— 全文（现场读数表 / 四条根因 / 改后语义表 / 门禁与独立预算的测试口径 / 真机复核待办）→ `docs/nn/remote-transport.md` §50 · 锚 `## §50` ·
同源条目 `§2026-09-22-goalnn-bulk-single-channel`（本条是它的更正/延伸：单通道与让路预算不变，改的是
**谁有抢占权**）

### §2026-10-01-goalnn-lease-orphan-reap（2026-10-01，孤儿租约早收：claim 后**零心跳**超 `ORPHAN_GRACE_SEC=180` 即回池；hub-only，协议面零改动）
> 决策 `DECISIONS.md` §2026-10-01-goalnn-lease-orphan-reap。归档 2026-10-11（第二轮瘦身）。

**决策**：租约若**自 claim 起一次成功心跳都没有**且 `now - claimed_at > ORPHAN_GRACE_SEC` ⇒ 判为孤儿，
走**同一条** `_collect_expired_locked` 回收路径提前回池（不等满 `CLAIM_TTL_SEC=300`），并记账本事件
`lease-orphan-reaped {job_id, worker, silent_sec, reclaims, ts}`。实现只在 hub 侧：
`hub/store_leases.py` 新增 `ORPHAN_GRACE_SEC` + 唯一判据 `_lease_state`（四态
`LEASE_NONE/ALIVE/EXPIRED/ORPHAN`）+ `_lease_held`（布尔视图，供拿不到常量的兄弟混入）。

**为什么**：认领是**单程**——hub 在 claim POST 到达时即设 owner+expiry+`last_heartbeat`，而
`lease_token` 装在响应 body 里；客户端读超时（`remote/job_lifecycle.claim_job`，`timeout=30s`）⇒
「hub 有主、世上无人持有 token」。还租与心跳都要 token ⇒ 这份 job 在 peek 里**隐身整整一个 TTL**
（2026-09-28 bc-human-retrial job `460b637b`：16:09:39 → 16:14:12，V100 干烧 5 分钟）。
立项理由不是省机时（触发苛刻、一年几次），是**队列诚实**：peek 看不见的 job 不该存在。

**判据只能长在既有事实上**：store 里唯一会写租约活动的信号是 `heartbeat()`——`/start` 只打
`computing_at`、`/ready` 只 `set_ready`、`/result` 只做 token 校验，hub **看不到**下载进度
（blob GET 不记任何租约活动，POST 面就是那 10 个）。把「零 /start / 零下载进度」写进判据会逼实现者
给四个端点各加一个写点；改成「零心跳」后**零新状态**（`_last_heartbeat` 不晚于 `_claimed[jid]["at"]`，
正是控制台 `last_heartbeat_ago` 读的字段）。

**三条边界**：① **push 腿豁免**——`PushDispatcher` 住 hub 进程内、只在 `_await_result` 里续租，
**上传段零心跳是它的正常形状**（判它孤儿 = 同一份活两处跑 + 回传 403 丢结果）；判别据 = 协议层已有的
`PUSH_WORKER_PREFIX` + `push_worker_id_of`。② **离线腿不适用**（`/offline/lease` 是小时级另一套，
不经 `_JobStore._leases`）。③ **手工认领（无 worker_id）适用**——它同样不可能有心跳。

**实现形状（★ 判据唯一，否则做出更坏的形状）**：池过滤 / `_claim_locked` 的 `recovering` /
`lease_worker` / `inflight` **四处同源**调 `_lease_state`。只在 `claimable_job_ids` 的过滤里加判据
是不够的——`_claim_locked` 会因 `job_id in self._claimed` 回 `held` ⇒ **池里看得见、谁都领不到**。
回收点仍只有 `_collect_expired_locked`（stale + 毒包计数 + `_drop_commitment_locked`），
**不许**用 `release()`：它不动 `_claimed`，那份 job 会被 highest 唯一性闸永久挡在门外。
无后台 tick：沿用「谁先看谁回收」⇒ 事件时刻 = 第一次有人看的时刻，`silent_sec` 是被看见时的静默秒数。

**代价（写下来才算诚实账）**：误杀 = 一次 reclaim（`_reclaims+1`，三度达 `FREEZE_AFTER_RECLAIMS=3`
冻成毒包）+ 进 `_stale_holders`（避让链在 ≥2 活跃 worker 时拒它重领）+ 结果回传 403 被丢
（`remote/result_upload._call` 吞成一行 ★ 日志）+ 同一份活两处跑。窄判据下只剩一种窗口：
**已收到 token 却在心跳线程起来之前死掉/卡住**（`remote/job_round.run_round` 在下载之前就起心跳）。

**被否决的备选**：① 认领下载两阶段（意向锁短 TTL + 就绪转正）——两端都动，云机旧码不认新语义就要
全网升级一次，不值得为一年几次的事故付升级税；② blind-abandon（凭 worker_id 放宽 H2）——开放 hub 上
等于允许别人 abandon 你的 job（可 DoS）；③ 过期回池后优先重领——治发现延迟，不治隐身本身；
④ 「静默 180s（从最后一次活动起算）」而非「自 claim 起零心跳」——会把「心跳过两次后死掉」的租约
提前判死（误杀率上升），而事故形状（零心跳）不需要它；⑤ 取 `CLAIM_TTL_SEC` 的一半当阈值——与
`HEARTBEAT_SEC` 脱钩且对「心跳过但慢」的活 worker 同样误杀。

**为什么值得记**（AGENTS §6.3）：① 有被否决备选（上面五条）；② **未来会重犯**——「给观测面加一条
写点就能让判据更准」是同族诱惑（本次拒绝了给 `/start`/`/ready`/`/result` 加写点），判据是
「这个信号在**今天的 store 里**有没有」；③ 不能就近表达——判据唯一性、push 豁免的理由、
误杀的具体代价跨 `store_leases`/`store_ledger`/`push_dispatch` 三处。

**指针**：全文 `docs/nn/remote-transport.md` §52 · 计划 `plan/lease-orphan-reap.plan.md`（2026-10-01
评审修订版，§7 记 O1–O6）· 实现 `nn-training/hub/store_leases.py`（`ORPHAN_GRACE_SEC` / `_lease_state` /
`_lease_held` / `_collect_expired_locked(orphan=)`）· `hub/store_ledger.py::claimable_job_ids` ·
回归 `nn-training/tests/hub/test_hub_leases.py`（4 例新用例 + 既有 TTL 边界用例补一次心跳）·
`tests/hub/test_hub_job_store_split.py`（方法计数 49 → 51）。
落账门禁：`tests/hub` 294/0 + push 腿族（`tests/remote/test_hub_push_dispatch.py` 等）绿 ·
ruff + mypy 全量绿。

### §2026-10-06-goalnn-pull-replica-any-unfinished（2026-10-06，用户报障：新 worker 上线「领不到」，要重启 trainer 才领得到；用户口径：只要没回传结果都算没完成，都能发出去竞速）
> 决策 `DECISIONS.md` §2026-10-06-goalnn-pull-replica-any-unfinished。归档 2026-10-11（第二轮瘦身）。

**背景**：Kaggle 新 worker 起来后 `no job yet` 刷了一两分钟，重启 trainer 才领到活。机制链：空闲 worker 的
候选只有可领取池（`hub/store_ledger.py::claimable_job_ids`，**排除活租约**）；而「活租约」由**独立心跳线程**
续租（`remote/job_round.py::_hb_loop`）⇒ 持有人主线程卡死（D 状态 / 挂住的挂载点）时那份活对所有人隐身，
且没有出口（`cancel_unsettled_jobs` 不撤在飞）。唯一解法是重启 trainer —— `trainer/dispatch_queue.py::RUN_ID` 每进程
随机 ⇒ 同一轮重发布换个 `job_id`，新身份自然可领。设计里那张表（`job_priority` 的 high/medium/low）与
`claim(mode="backup")` 机制都保留着（§2026-09-22-goalnn-race-retired-priority-only：删判定、留机制），
但 **pull 线从没接上**（只有 push 腿用；`acquire_job` 硬写 exclusive、`peek` 永不返回在飞 job）。

**决定**：未完成就发得出去 —— `claimable_job_ids`（∧无活租约）与 `inflight_job_ids(not_held_by=…)`（∧有
活租约）成为同一份「未完成」判据的两个视图（`_unfinished_pending` 是唯一筛子）；`peek` 每课程先看池
（`mode="exclusive"`），池空则看在飞集并发**备份副本**（`mode="backup"`）；`acquire_job` 按候选自带的模式
认领。排序交给优先级表；认领模式由 **hub** 定（只有它知道有没有活租约）。备份副本**不打** `/start`
（`computing_at` 是主人的掉队时钟，R2-C1）且 `/ready` 不报身份（不写主人的 `_last_heartbeat`）。

**否决与否决理由**：① 设 hub 侧「1 主 + 1 备份」上限 —— 否（用户口径是「都能发出去竞速」；副本数天然被
空闲 worker 数封顶，上限那套住 push 腿的派发器里）；② 恢复无排序的竞速广播 —— 否（§2026-09-22 删的就是
它：白烧 GPU）；③ 只在 worker 侧加整份 job 的墙钟上界让卡住者自己放手 —— 不够（那是另一条因：本条的
持有人**心跳还活着**，主线程卡死时上界也读不到；两条并行修）；④ 让 hub 撤销在飞租约（takeover）——
否（输家的工作**注定**白烧，而备份副本可能先赢；且会动 `_reclaims` ⇒ 毒包熔断阈值被自己人喂满）。

**违反后果**：又在 `peek`/`acquire_job` 里各判一次「能不能领」⇒ 两套会漂的判据（出现「peek 说能领、
claim 说不能」）；把 backup 的回传当 403 确定性失败上报 ⇒ 一个赢家把输家炸成训练停腿；备份打 `/start`
⇒ 掉队救援永久沉默（现场看着像「机群不救援」）。

**落点**：`nn-training/hub/{store_ledger,queue_claims}.py` · `nn-training/remote/{job_lifecycle,job_round}.py` ·
测试 `nn-training/tests/hub/test_priority_schedule.py`（七条新用例，旧形状全红）。
**指针**：`docs/nn/remote-transport.md` §68（机制链 / 落地表 / 边界 / 真机判据）。

### §2026-10-08-goalnn-dispatch-model（2026-10-08，派发模型重构收口：课程无模式 + 接管（hold）唯一真源 + BC 独占；plan/worker-type-dispatch-model M1–M6）
> 决策 `DECISIONS.md` §2026-10-08-goalnn-dispatch-model。归档 2026-10-11（第二轮瘦身）。

- **背景**：旧模型把「在线/离线」当**课程的一等概念**（`_modes` + pin + `authority_of` 五档 +
  `parked` 派发闸 + 离线租约），横跨 hub / 控制台 / trainer / 云机四层，三个后果已经出过现场：
  ① 多机不能并行（`_busy_locked` 是**全局**一拖一）；② 云机掉线 = 课程永久停摆（租约挂着、
  模式停在离线、本机等待永不恢复，§67 报障二）；③ 掉线后没有自动回落。
- **决定（用户口径 D1–D4）**：**课程无模式**，派发只看两件事——**这门课有没有被接管（hold）**
  与 **这份活归谁（job 自己的 role）**；**活性只认进度信号**（D1：心跳不算）；接管期间队列任务
  **压下不撤单**（D2：掉线后即可被协作盘领取）；**一拖一放 hub、按 worker**（D3：清单 `?worker=`
  才是同参可领，缺省是**上界**）；**BC = kind=bc 队列作业**（D4）。
- **裁决 Q1–Q5（全部采纳）**：① Q1 无包 claim **不建 hold**，导包走独立软态 `pending_export`
  （hold 推迟到「包到手」——导包期本机照跑、协作盘照领，这是**必付代价**）；② Q2 掉线阈值
  **维持 900s**，但打点必须**下沉轮内**（完成事件驱动，M ≤ 300s）；③ Q3 一拖一判据放 **hub**、
  清单带 `?worker=`（不采纳云机侧自律）；④ Q4 旧云机**不兼容**：claim 缺 `?proto=2` ⇒ 409 且
  `busy:true` + error 全文（旧日志能看见「请刷新 notebook」且**不双跑**）；⑤ Q5 **领 BC 算 drain**
  （hold 与 BC 互斥，两型都能领 BC、领取后独占、900s 无 epoch 让出）。
- **P0-5 加固（本机解锁双通道）**：trainer 每轮边界直问 `GET /offline/hold?course=`（≤3s 超时、
  失败退文件），文件通道的 `held` 条目带 `last_progress_at` 并**就地 900s 自判活**——控制台进程
  死掉时冻结的文件会**自行过期**，不会把本机永久钉在 held。
- **★M5（BC 独占）落地**：双角色 kind 集住 `common/manifest.py::BOTH_ROLE_KINDS`（`KIND_ROLES`
  不动；豁免的只有角色闸）；bc **不发备份副本**（store 当面拒 `no_backup` + peek 不进备份候选 +
  push 腿不试）；**进度租约**（`_last_progress` ← `POST /jobs/{id}/epoch` 唯一写入点，
  `BC_PROGRESS_STALE_SEC=900s` env 可调，与 hold 的 900s **巧合同值、语义不同，禁合并**）；
  `_lease_state` 的 bc 分支只认进度 ⇒ 卡死的 bc **不会把自主盘永久钉在 drain 上**；
  **drain 互斥两腿**：带 hold 的盘领不到 BC（跨课程腿）+ 在跑 BC 的盘领不到课程（busy 腿）。
- **一处对 plan 字面的偏离（有意，写死原因）**：plan/F6 说「`role_blocked` 扩成
  `(job_id, role, worker_id)`」——落地时按**门面契约守卫**（`_HubQueue` 与 `_JobStore`
  同名方法必须**逐字同签名**，闭集 34 条）改成**兄弟函数** `queue_claims._drain_blocked`
  接在三个拉活面（`claim_next` / `peek_jobs` / `claim_job`）上：判据照样全在 hub 侧、
  三条腿共用一处，而那个同名面不被迫长出一个 store 侧永远用不上的形参。
- **一处未测（如实记）**：plan §3-M0 要求从既有回传的 `iters[].wall_sec` 统计单轮 P50/P95
  （P95 > 600s ⇒ 重开 Q2）；本机**没有真机离线回传语料**（`offline/` 产物只在 pytest 临时目录）
  ⇒ 未测，真机第一份回传后补记（全文 `docs/nn/remote-transport.md` §72）。
- **落点**：`hub/store_leases.py`（role_blocked 顺序 / BC 进度租约 / 无备份）· `hub/queue_claims.py`
  （`worker_holds` / `worker_bc_drain` / `_drain_blocked` / `hub.job_kind` 转发）· `hub/queue_offline.py`
  （busy 腿的另一半）· `remote/push_dispatch.py`（备份过滤）· `remote/offline_boot.py`
  （`try_take_bc_job` + `_run_bc_once` + `resolve_courses(holds=)`）。
- **测试**：`tests/hub/test_hold.py` 三条新用例（无备份 / 进度租约与让出 / 双向互斥）·
  `tests/remote/test_offline_bc_leg.py`（自主腿的闸与接线，6 例）· `tests/remote/test_hub_push_dispatch.py`
  （push 不备份 bc）· `tests/common/test_offline_task_queue.py`（`holds["mine"]` 回填）。
  **先红后绿实测**：把三条语义分别换成 `if False:` / 关掉 drain 腿，对应用例逐条转红（记录见提交信息）。
- **违反后果**：拿心跳当活性 ⇒ §68 假活重演（进程活着、训练没在推进）；拿 bc 发备份 ⇒ 影子跑者
  复制算力且没有 epoch 可判活；把 drain 判据放客户端 ⇒ 云机换台/重启即绕过（Q5 被架空）。

### §2026-10-09-goalnn-course-workers-removal（2026-10-09，`workers` 从课程文件退场：机器级键；kind=iter 的 wire 补一档「0 = 节点自定」）
> 决策 `DECISIONS.md` §2026-10-09-goalnn-course-workers-removal。归档 2026-10-11（第二轮瘦身）。

- **背景**：用户 2026-10-09「课程里的 `workers: 8` 不合理——课程并不知道它将会在哪个环境做 rollout」。
  代码事实：`curricula/*.jsonc` 167/167 门课都写 `workers`（164×8、3×2，复制粘贴常量）；远端 kind=iter
  那条腿取 `remote_iter_workers or args.workers` ⇒ **训练机**的本机配额（8）被当成**节点并发**发下去，
  而节点侧夹取只降不升（`min(requested, …, cpu_worker_slots())`）⇒ 96 核机器上 `min(8, 94) = 8`。
- **备选与否决**：① 只改 value / 加值校验——否，值描述的是机器，课程文件不是它该待的地方（rl-config §1.1
  A 类判据）；② 「不下发 workers」（spec 不带键）——**否（评审阻断）**：wire 上不可表达（`ROLLOUT_SPEC_DEFAULTS`
  缺席=1、显式 0 当时拒收、`build_iter_spec` `else 1`），真链路会变 8→**1**；③ 新增 `workers_auto` 布尔字段
  ——否，多一个可漂字段，而 0 已有定义可用；④ 把「缺席」默认也改成 0——否，会改手写/在飞 spec 的字节语义
  且让测试依赖机器核数；⑤ 剃存量 167 个文件的键（用户已裁决「永不剃」）——否，课程字节 = `course_fp`
  （门过滤 / D14 去重 / 血缘），为死键抖动血缘不划算；⑥ 删 `CourseConfig.workers` 字段——否，
  `extra="forbid"` ⇒ 167 门课拒启；⑦ 告警放 `apply_course`——否，只读视图 `course_openable` 同链，
  控制台每拍轮询重复打 + 弄脏 `run_rl_cluster --json`；⑧ 照抄 `with_rollout_workers`——否，离线段的 spec
  由**节点自己**拼，kind=iter 由训练机拼，「谁在拼 spec」不同。
- **决定**：`workers` 判定为**机器级**键 ⇒ 课程侧读面删除（`flat_overrides` / `RESTART_ONLY_FIELDS` /
  ladder 模板），字段与存量键永久保留，死键由**开课侧**一行告警点名；本机配额与离线段口径不动。
  wire 侧 `manifest.rollout.workers` 补一档 **显式 `0` = 节点自定（auto）**（缺席仍 = 1；负值仍拒收），
  节点按 `cpu_worker_slots()` 定档（96 核 ⇒ 94）并出「并发定档」行；发布侧不再回退 `args.workers`，
  `--remote-iter-workers` 只剩操作员加压阀语义。
- **违反后果**：把训练机读数当节点并发 ⇒ 大核机器被钉死在 8（本次病灶）；把 0 读成 1（或让归一化拒收 0）
  ⇒ 节点并发从 94 掉到 1（比现状更糟）；剃课程键 ⇒ `course_fp` 断裂（门过滤 / D14 拒收）；
  删字段 ⇒ 167 门拒启；告警放进只读链 ⇒ 控制台轮询刷屏 + `--json` 契约回归。
- **测试/证据**：`tests/remote/test_remote_iter.py`（发布侧 0 保留 / 节点自定取核数口径 /
  env 正整数压上限 / env=0 不塌成 256 / 训练侧不发 `args.workers`）· `tests/common/test_manifest_split.py`
  （0 接受 / 负值拒收 / 缺席仍 = 1）· `tests/biz/test_hot_reload.py`（死键读面、`same` 判定、告警文案）·
  `tests/biz/test_course_spec_split.py`（模块面闭集 + 门面转发）。门禁 `bash tools/githook/nn-python-gate.sh`
  （ruff + mypy + tests/ + e2e/）绿（2026-10-09，72s）。
  —— 全文（评审 R1–R9 处置、逐文件落点）→ `plan/course-workers-removal.plan.md` ·
  wire 档案 → `docs/nn/remote-transport.md` §76 · 键分类 → `docs/nn/rl-config.md` §4

### §2026-10-10-goalnn-rollout-node-auto-register（2026-10-10，采样节点自注册：hub 成为 `rl-config.json` 第二写者）
> 决策 `DECISIONS.md` §2026-10-10-goalnn-rollout-node-auto-register。归档 2026-10-11（第二轮瘦身）。

- **背景**：采样节点（云机 rollout / eval）原来靠人工把 ★URL + ★authKey 抄进本机 `rl-config.json` 的
  `nodes[]`；quick tunnel 每次重连换名，没同步就是整天 HTTP 530。用户指令：云机自报自注册。
- **备选与否决**：① 接收端放**控制台** —— 否（控制台 REST 对非回环请求 403，云机够不到）；
  ② 另写一份 `remote-nodes.json` —— 否（读取面 / 控制台表 / 派发三处都要加第二事实源）；
  ③ `register` 对既有 managed 条目**无条件 re-enable** —— 否（会顶掉运维在会话进行中的停用，
  且新会话 `agent.auth` 必是新 key ⇒ 若无条件保留则第二会话起永久 disabled，必须靠状态机而非忽略）；
  ④ 记 `last_seen` —— 否（无合法落点：admin 禁模块级可变状态、`STATE_WRITERS` 是精确集合、写条目 = 60s 一写）。
- **决定**：`POST /admin/nodes/register|unregister` + `GET /admin/nodes`（Bearer = `HUB_TOKEN`）由 hub
  upsert `rl-config.json` 的 `nodes[]`：只动这一项 + 原子替换 + **无变化不写盘**；新条目打
  `managed:true`/`enabled:true`；**`enabled` 归控制台** —— 既有条目只在「上轮干净收工」（带
  `unregistered_at`）时恢复，否则原样保留；`concurrency` 只在**新条目**且 body 给值时才写、且永不改写
  （缺省不写键 = 派发按 `ping.cpus`）；云机收线 best-effort unregister（`enabled=false` +
  `unregistered_at`，**不删**）。永久停用 = **删条目**。ipynb 改名 `ipynb/rollout.ipynb`，逻辑住
  `nn-training/remote/rollout_node.py`（cell 只留 CFG/凭据/保活/clone/调用）。
- **违反后果**：谁把「新会话回来」写成无条件 re-enable，就顶掉运维的停用；谁给 register 写死
  `concurrency=1`，96 核云机被静默限成单槽；谁在 hub 侧绕开原子写/鉴权，就是第二个「rl-config 被写坏
  且无痕迹」的事故源；谁把 bun/cloudflared 安装内联回 cell，就复活「代理注入后公网不通」那类事故。
- **测试/证据**：`tests/hub/test_node_register.py`（28 例：F1 三路径 · 字段域 · 本机表节点 409 · ping 门
  422 与 `skipPing` · unchanged 不写盘 · 原子写后 JSON 合法 · GET 脱敏）· `tests/remote/test_rollout_node.py` ·
  `tests/remote/test_rollout_node_notebook.py`（cell 可编译 · CFG 覆盖模块读的键 · 凭据先于 `ensure`）·
  `tests/test_remote_dag.py`（`remote.rollout_node: 1`）· 各 hub 拆分守卫。
  —— 全文（协议字段 / F1–F13 处置 / 残余语义 / 真机冒烟项）→ `docs/nn/remote-transport.md` §78 ·
  `plan/rollout-node-auto-register.plan.md`


**家族 F — 传输让路税**

### §2026-10-02-goalnn-transfer-residual-yield（2026-10-02，让路税清算：条件让路 + 按传输累计上限 + 观测补面）
> 决策 `DECISIONS.md` §2026-10-02-goalnn-transfer-residual-yield。归档 2026-10-11（第二轮瘦身）。

**背景**：L2 真机实测一条 wire 传输让路 **7.0s（= 传输时间的 38%）**，其中 **5.5s 压在关键路径**
（`payload` 1.0 + `blob:opt` 2.0 + `blob:ref` 2.5）。机制：控制请求整体在途期间 `_read_body` 每
256KB 分片都无条件让路，而旧预算只有「**单次调用** ≤5s」、**一条传输无累计上界**。

**备选与否决**：① 保持「无条件让路」（2026-09-25 §50 现状语义）—— 否：`p0_p95=1.02s` 远低于既有
`≤6s` 门槛（余量 ≈6×），让路买到的保护用不完，而税随取消环 1.5s 周期结构性复发；② 直接默认删让路
（`never`）—— 否：没有真机 `p0_*` 对照前不拍死，留 `always`/`never` 逃生口，按预注册门槛现场裁。

**决定**：让路条件化（**最老在途**控制请求 ≥ `YIELD_AFTER_SEC_DEFAULT=1.0s` 才让）+ 按传输累计 ≤5s；
库层缺省保持老语义（0.0 / None），由 worker 显式装配 `--bulk-yield {auto,always,never}` 且 `worker_loop`
**finally 还原**；观测补面（label 带优先级 / `p0_p50` / 排队按 jid 归属 / 预取命中入账 + 每轮摘要 /
`wire_report.py` 调度账）。两条预注册门槛（不改默认）：预取 `hits/misses < 1:3` 且白传 ≥3MB ⇒ 默认关；
`never` 臂下 `p0_p95`/`p0_max` 劣化 <2× ⇒ auto total 收到 0。

**违反后果**：装配不还原 ⇒ 同进程后续测试确定性变红（`test_control_plane_bypass.py` 的 bulk ~0.1s、
age 到不了 1.0s）；把「单次」预算当「每条传输」⇒ 改库层缺省语义并丢掉 45s/60s 的上界推导；
`_wire_hit` 落 `_ensure_payload` ⇒ 把 push 腿误标为预取命中。

**指针**：全文 `docs/nn/remote-transport.md` §53 · 现场账 `docs/nn.progress.md` 2026-10-02 节 ·
计划 `plan/transfer-residual.plan.md` · 回归 5 文件新 19 例 + 1 例加断言 · 门禁 nn **3483 passed /
9 skipped** · 根 `bun run check` **2345 pass / 0 fail**。


**家族 G — 自主段起点与打包新鲜度**

### §2026-10-04-goalnn-opt-blob-must-ride-the-pack（2026-10-04，自主段起点动量必须种子进 blob_cache；合成轮只声明「本地可兑现」的 opt sha）
> 决策 `DECISIONS.md` §2026-10-04-goalnn-opt-blob-must-ride-the-pack。归档 2026-10-11（第二轮瘦身）。

- **背景（真机事故）**：Colab TPU 离线盘抢占到在线课 x20-adv-acc（计划 it195→it250），
  rollout 每轮正常跑完 184 局，紧接着 **PPO 起步前**失败：
  `/jobs/1f05d5db170855c3/blob?name=opt` 3 次重试后 `unknown url type`——
  整段停在 it196（每重试白跑 33s rollout）。
- **根因（两条，都在「自主段没有下载通道」这条前提下）**：
  ① `plan_run._run_iteration` 用 `run_job("", "")` 合成轮次 ⇒ `_resolve_blob` 只有
     `blob_cache/<sha>` / preloaded 两个本地源；而起点 `opt.tar` 字节（包根 / 产物目录
     `it-N/opt.tar` / job 目录 `blob.opt`）**从不进 blob_cache** ⇒ 每轮 miss ⇒ 向空 base_url
     发 GET（`_get_with_retry` 还把它当瞬时抖动退避重试 3 次）。
  ② `_seed_start_checkpoint` / `plan_run` 三处在**没有本地字节**时退回 `manifest.opt_sha`
     ——那是 hub 侧字节的地址，自主段无从兑现 ⇒ 幽灵声明（必失败；且旧轮次的 sha 还会把
     错动量接上来）。
- **决定**：① 新增 `plan_handoff._seed_opt_blob_cache`（与 `_seed_ref_blob_cache` 同规）：
  按 产物 `it-N/opt.tar` → 包根 `opt.tar` → job `blob.opt` 找字节，种进 `blob_cache/<sha>`，
  **返回本地字节的 sha**；`_seed_start_checkpoint` 与 `run_loop.apply_resume_overlay`
  （续跑锚点）都改用它赋 `last_opt_sha`（进 plan_run/run_loop 门面 + 交接面 20 名）。
  ② `last_opt_sha` 一律**只声明本地可兑现的 sha**（`_stored_opt_sha` 兜底；无字节 → 空 +
  响亮 WARN 说明「按 Adam 从头跑 + 重导带 opt 的包」）。③ `_get_with_retry` 开头拒空
  `base_url`（确定性 `ProtocolError`，不再 3 次退避 + `unknown url type` 误导文案）。
- **被否决**：把 `import_bundle` 的起点落位从 `it-{idx.it}` 改成 `it-{idx.it-1}`——
  语义上更「教科书」（包件 = W(it-1)），但它被既有用例明钉（`it-003/weights.json`），而
  消费者读的是包根 `init_weights.json` + 三个 seed 链 ⇒ 改它只是无谓的爆炸半径。
  真正的缺陷在**消费侧不看手边的字节**，种子链覆盖了两种落位。
- **落点**：`nn-training/remote/{plan_handoff,plan_run,run_loop,http}.py` ·
  回归 `nn-training/tests/remote/{test_bundle,test_download_split,test_plan_run_split,
  test_plan_handoff_split}.py`（新增 3 例：起点动量进 blob_cache 且空 base_url 可解析；
  种子三来源 + 无字节返回空串；空 base_url 不重试）。
- **门槛**：nn python gate 绿（**3606 pass/7 skip**；ruff+mypy 干净）。
- **指针**：全文 `docs/nn/remote-transport.md` §62；同族前两次 §59（seize）/ §61（sympy）
  与 2026-10-03 的 ref 版（bundle 带 ref + 启动期种子）。

### §2026-10-04-goalnn-pack-freshness-on-handoff（2026-10-04，抢占在训在线课必须重导包： 权重/动量维度 + **代码**维度；hub 有包那条腿也要问控制台）
> 决策 `DECISIONS.md` §2026-10-04-goalnn-pack-freshness-on-handoff。归档 2026-10-11（第二轮瘦身）。

- **背景（用户报障）**：「如果只在开课时生成离线包，然后手工转为在线模式，那么训练中途被
  离线 worker 抢占后，这个课程在线训练的权重和 opt 不就全丢了吗？」——属实，两个放行口叠加：
  ① 自动导包的规则表第 ⑥ 条「已有包 ⇒ 不导也不作废」（热切语义），② **有包**那条 claim 腿
  （`note_claim` 翻 mode）**从不问控制台**。而离线腿的续跑锚点只认「回传 / 人工导入」的轮次
  （`queue_resume.resume_sources`），**看不见本机在线轮** ⇒ 云机拿旧包 = 回到旧起点重跑，
  在线训练的权重与动量白丢；包里的 `code.zip` 也是导出那一刻的快照 ⇒ 连代码都是旧的。
- **决定**（判据 = 「包是否仍代表当前起点与当前代码」，全在控制台侧判）：
  ① 规则表 ⑥ 拆成 ⑥/⑥'：包的 mtime **不早于**「活动权重（`tmp/<课>/weights.json`）mtime」
  且**不早于**「`code.zip` 源文件最大 mtime」⇒ 复用（不导不废）；任一更旧 ⇒ **作废 + 重导**
  （⑥'，与 2026-09-22「重启离线课要重打包」同一条）。
  ② 代码新鲜度判据：`newestCodeMtimeMs()` 扫 `nn-training` 的 `.py`/`.jsonc`，排除
  `tmp/weights/__pycache__/tests/` 与一切点目录（**与 `pack_code_zip` 同表**，跨语言逐名
  对账用例钉住）；**不比对 commit**——`pack_code_zip` 明说「含未提交修改」，HEAD 相同不等于
  字节相同。
  ③ hub：**有包**的自动课 claim 成功也要请控制台核对新鲜度（`hub/offline._ask_console_freshness`，
  与缺包触发共用同一套节流/上界账本）。控制台在**本次 HTTP 响应内**同步作废旧包 ⇒ 云机随后
  取包 404、等新包（竞态在响应返回前关闭，不需要另设「翻牌时间闸」）。
- **被否决**：(a) 扩展 `resume_anchor` 去扫本机在线轮——本机增量只有「活动权重 + 每轮
  `ppo_ckpt_remote`」，没有 `row.json`（「同轮齐全」语义会被破坏），且**代码维度它救不了**：
  包是唯一携带代码的通道；(b) 改 `import_bundle` 的起点落位（同 §62 的否决）；(c) 只在
  「开课/重开课」重导（现状）——正是本 bug。
- **落点**：`dashboard/src/server/bundles/export.ts`（`weightsMtimeMs` / `newestCodeMtimeMs`
  + 排除表常量）· `dashboard/src/server/actions/course-mode.ts`（规则表 ⑥/⑥' + 两个调用点）·
  `nn-training/hub/offline.py`（`_ask_console_freshness` + claim 成功回执 `handoff` 字段）·
  回归：`dashboard/tests/course-mode-bundle.test.ts`（纯表 3 例 + 扫描/对账 2 例）·
  `nn-training/tests/hub/test_auto_handoff.py`（有包 claim 问控制台 / 不可达降级；autouse 桩
  防真打控制台）。
- **门槛**：nn python gate 绿（**3608 pass/7 skip**）；dashboard `typecheck` +
  **1317 pass/0 fail**。
- **指针**：全文 `docs/nn/remote-transport.md` §63。


**家族 H — 补传腿与自主 worker 收工**

### §2026-10-07-goalnn-offline-deliver-isolation（2026-10-07，补传腿忙等修复 + 独立进程：落地 plan/offline-deliver-isolation 的 P0+P1）
> 决策 `DECISIONS.md` §2026-10-07-goalnn-offline-deliver-isolation。归档 2026-10-11（第二轮瘦身）。

- **背景**：云机 `x21-psh-b` 530 起 PPO 单步 `0.186 → 5.26 → 7.40 s/step`（墙钟 ≈**40×** 于
  编译+追踪+拷贝之和 ⇒ 训练线程被抢 CPU/GIL，隧道恢复即自愈）。诊断 `plan/tpu-cpu-silent-downgrade.plan.md` §9/§10；
  设计与两轮评审 → `plan/offline-deliver-isolation.plan.md`（§9 一审 / §10 二次评审六条）。
- **根因（代码级）**：`_repost` 是唯一「只唤醒、不消费」的标志 —— `_drain_loop` 认它当唤醒源，`_sync`
  探活失败又放回 ⇒ 内层 `while` 立刻退出、**不 wait 也不干活** = 100% 核自旋（实测 0.6s 空转 **50085 圈**）；
  且忙等期间这条腿零日志。
- **判据（新不变量）**：`_idle_spins` 只在「这一圈既没干活、也没 `wait`、也没收线」时 +1 ⇒ 修好后**该分支
  不可达** ⇒ 断言 `== 0` 是确定性的（无窗口/容差/sleep）；`_drain_ticks` 只作埋点（它每 0.5s 超时唤醒仍涨）。
  P0 顺序 = 先落计数器（不改行为）⇒ 未修代码上确认红 ⇒ 再修。
- **P0**：`_repost` 降为工作项 + 持久集（只对真正处理过且 `ok`/`skip` 的销账，`stop`/被截断的一律留着）；
  `close()` 唤醒条件补 `_repost`；**欠账落盘**（`delivered.json` 的 `owed_reposts`——该轮早已记账，只靠内存
  就永久丢 hub 侧那一轮的 `eval_rows`；`rejected` 按 `weights_fp` 校验）；毒丸项（同一 it 连续 3 次异常 ⇒
  降级销账）；每轮埋点 `cpu=+x.xxs ticks= idle= pending= repost=`（`os.times` 差 = 云上 H6a/H6b 唯一判据）。
- **P1**：`remote/deliver_worker.py`（子进程：控制通道 / 状态面 / idle 三合一 / tick·stop 预算 / **stdin EOF
  判父死**）+ `remote/deliver_proc.py`（`DelivererProcess` 与 `OfflineDeliverer` **同接口** = `DelivererLike`
  Protocol；`make_deliverer(mode)`；子进程起不来 ⇒ **sticky 降级线程模式而补传仍送达**——老包没有新模块，
  这是上线后的常态）。切两个模块是被 **LOC 预算**（单文件代码行 <1000）逼的。
- **实现中抓到的真 bug（两轮评审都漏，慢层用例抓到）**：① `close()` 先关 stdin ⇒ 子进程把段末 flush 误当
  「父进程已死」退出；② 子进程收线时 sync 推不动会等满预算 ⇒ 改成「一趟推不动就收线」（budget 是上界不是目标）。
- **门禁**：nn python gate **3747 passed / 0 failed**；顺带修 `e2e/test_auto_handoff_e2e.py` 那条赌开发机
  开着 dashboard 的用例（HEAD worktree 上复现为红）。慢层真 spawn 刻意只留 5 例：8 次 python 启动会把邻居
  `remote_iter` 顶红（实测）。
- **落点**：`nn-training/remote/{offline_deliver,deliver_worker,deliver_proc,plan_handoff}.py` ·
  `nn-training/tests/remote/test_offline_deliver_{async,proc}.py` · 全文 → `docs/nn/remote-transport.md` §69。
- **未做（显式）**：P2 —— `_eval_rows_for` / `_row_for` 的增量读（33MB 全量解析），不在本次范围。

### §2026-10-07-goalnn-offline-graceful-exit（2026-10-07，自主 worker 收工即停：终态短窗口 + 保活收工即停）
> 决策 `DECISIONS.md` §2026-10-07-goalnn-offline-graceful-exit。归档 2026-10-11（第二轮瘦身）。

- **背景**：Kaggle 自主 worker 现场——两门课 17:03 跑完、17:04 hub 已报 `completed` + 「本会话已跑过这份包」，
  却**空转到 17:33**（29 分钟）才收工；收工后 `[keepalive] alive` 一直报到 17:49。两条根因**性质不同**：
  ① 空烧 = 全终态也走 `idle_wait_sec=1800`（`_run_auto` 的空队列分支）；② 收工后保活从不 `set()`（全仓无一处），
  且 `CFG.course` **点名路**直调 `_run_batch`、**不过 `_run_auto`** ⇒ 收工语义必须落在**两条路的公共层 = notebook**。
- **决定**：① 新增 `TERMINAL_STATES={completed,not_offline}` + 纯函数 `all_terminal(rows, served)`；
  **判据并上「本会话已跑过这份包（同 sha）」**——现场那门是 `claimable` 行、只被 `_eligible` 的 served 过滤
  （`state=ready`），**只判 state 是终态修不掉现场**；为此 `resolve_courses` 增加第三返回值 `manifest`
  （原始 hub 行：`picks`/`blocked` 都不带 `state`，且到空队列分支时 `picks` 恒空）。`_run_auto` 在
  `mode != "drain"` **之后**插终态窗口，用**独立**锚点 `terminal_since` 与**独立**预算
  `idle_wait_terminal_sec`（缺省 `300`，走 `_num` ⇒ `0` 合法）。
  ② notebook cell 1 的 `_run` 外套 `finally: _keepalive_stop.set()`；保活 Event 改**模块级单例 + 线程去重**。
- **诚实边界（写进文档，别当已证）**：保活是 daemon 线程 ⇒ 停它**不影响 kernel/TPU**（危害只是日志噪音 + 线程泄漏）；
  Kaggle 无 `unassign` API ⇒ 默认只把空烧 29 分钟压到 300s；`shutdown_kernel_on_exit=true`（默认关）走
  `os._exit()`，**杀 kernel 是否让 Kaggle 释放会话/TPU 未经验证**；`set()` **不会**触发 Colab 的 `unassign`
  （那个分支只在见到 `/tmp/battle-halt-request` 哨兵时才调）。
- **否决与备选**：只判 `state ∈ TERMINAL_STATES`（**修不掉现场**，R2）· 把收工序列散在 `_run_auto` 的 return
  （盖不住点名路；且 release/停心跳在那里是**空操作**——租约与心跳全在 `_run_batch` 的 per-course `finally` 里生灭）·
  `shutdown_kernel_on_exit` 塞进 `CFG_KEYS`（元组语义 = 「`run()` 会读的键」，它只有 notebook 读 ⇒ 不进）·
  默认 0 立即收工 / 调小 `DEFAULT_WAIT_SEC` / 收工不 release / hub 侧加字段 / Kaggle 造哨兵文件（详见 plan §3）。
- **落地**：`remote/offline_boot.py`（`IDLE_WAIT_TERMINAL_SEC` · `TERMINAL_STATES` · `all_terminal` ·
  `resolve_courses` 三元组 · `_run_auto` 终态窗口）· `ipynb/battle.offline.ipynb`（cell 1：单例去重 + 收工 `set()` +
  `os._exit` 开关 + 两个新 CFG 键）· 单测 `tests/common/test_offline_task_queue.py`（5 条新用例）·
  `tests/remote/test_offline_notebook.py`（5 条文本守卫 + `CFG_KEYS`）· `e2e/test_auto_handoff_e2e.py`（解包三元组 +
  `idle_wait_terminal_sec: 0` 防挂 300s）。
- **门禁**：nn python gate（ruff + mypy + tests/+e2e/）；定向子集 203 passed（云机侧单测）+ 15 passed（e2e auto-handoff）。
- **落点**：全文 → `docs/nn/remote-transport.md` §70；计划（含一轮评审处置 R1–R8）→ `plan/offline-worker-graceful-exit.plan.md`。

### §2026-10-10-goalnn-deliverproc-final-flake（2026-10-10，补传腿重启的满载 flake：判据对齐「可判定」的证据 + 账本优先）
> 决策 `DECISIONS.md` §2026-10-10-goalnn-deliverproc-final-flake。归档 2026-10-11（第二轮瘦身）。

- **背景**：慢层 `tests/remote/test_offline_deliver_proc.py::test_restart_does_not_replay_consumed_commands`
  满载约 1/6 红（`result POST 出现 2 次`），单跑/空载必绿；同一用例 §74 记过另一种显形（自锁挂死）。
  用户指令：修这条既存 flake。
- **量出来的机制**（只读探针挂在并发全量上）：`hub 收到 POST` 与 `子进程把「已送」落盘` 之间隔着一趟
  真网络 —— 在那窗口里杀子进程，父侧**所有**磁盘证据（状态面快照 + 账本）都还说「没送」⇒ 按设计
  **重述一次**（hub 侧覆盖写）。逐轮产物同理。
- **备选与否决**：① 让子进程**先落「已送」再 POST** —— **否**（把「重复一次」换成「丢一份段末摘要」，
  与 §10.3「未送达要响亮记录」的已记录要求冲突；两将军问题下只能二选一）；② 父侧问 hub「收到了吗」
  —— **否**（父侧零网络是这条腿的隔离面之一，且隧道断时它照样答不出来）；③ 把断言放宽成 `<= 2`
  —— **否**（含糊、且丢了「已落盘 ⇒ 绝不重述」这条真判据）；④ 把两条 lock/慢层用例的杀点一直
  留在窗口里 —— **否**（不可判定 = 必 flake）。
- **决定**：① 慢层用例的**杀点同步到磁盘证据**（账本记全 3 轮 + `result_done`；不是 hub 那边的计数），
  此后断言「result POST 恰好 1 次 · `final` 行只有 1 行 · 已投轮次各恰好 1 次」，重启后再摆第 4 轮
  断言**新积压照推**；② 窗口那条路（`result_done` 钉成 False ⇒ 必须重述 + 有界返回）留在快层
  §74 的 `test_restart_restating_the_final_does_not_self_lock`；③ `_result_done_from_disk()` 改
  **账本优先、快照兜底**（账本写完即落盘，快照每 tick 才刷 ⇒ 先看快照会白重述一次 ~1.9MB 的摘要，
  且 `close()` 会虚报「段末摘要未送达」）。
- **违反后果**：再往「窗口里恰好一次」上写判据 ⇒ 满载必 flake（不可判定）；把子进程改成「先落盘后
  POST」⇒ 段末摘要会**静默消失**（比重复投递严重）；父侧为了判重去碰网络 ⇒ 破坏这条腿的隔离面。
- **测试/证据**：新用例 `test_result_done_prefers_the_ledger_over_a_stale_status_snapshot` 先红后绿 ·
  慢层单文件 12 连跑 0 红 · 两两并发全量 A/B（各 3 波 × 2 并发、同一时段同一配置）：改动后 **0/6 红**，
  纯净 HEAD（`/home/hj/battle-base`）**3/6 红且全是同一条断言**（`result POST 出现 2 次`）·
  nn 门禁绿（ruff + mypy + 3971/3971）。
  —— 全文（探针原始记录 / 逐条判据 / 被否决）→ `docs/nn/remote-transport.md` §77


**家族 I — 云机日志与 worker 身份**

### §2026-10-06-goalnn-cloud-worker-log-diet（2026-10-06，用户指令「删除云机 worker 刷屏 log」）
> 决策 `DECISIONS.md` §2026-10-06-goalnn-cloud-worker-log-diet。归档 2026-10-11（第二轮瘦身）。

**背景**：用户贴出云机（Kaggle）worker cell 输出里的六行，要求删掉：`job …: DataParallel 生效（…）`、
`[ppo] update start: … chunks x … epochs`、`bulk payload/P1: 让路合计 …`、
`prefetch: held=… hits=… misses=… 本轮下载=…MB 会话累计=…MB`、
`result POST ok: … bytes … (attempt k) [同内容 JSON 体为 …]`、`job … done — result accepted [回传 …]`。
共同形状：**每 job / 每轮必然一行**，而信息要么是静态事实的复述，要么已在别处（wire 行 / hub 侧 / 异常行）。

**决定**：这六行**删除**（不降频、不加开关），每 job 的观测出口收敛到既有的一行 wire 账
（`wait=…/yield=…` 调度账 + 各段字节/秒 + `phases in/out/ppo/other`）；**异常与真异常路径各自仍然响亮**
（`result POST 409`（竞速输家）/ `403`（backup 丢弃）、`cuda-dp 但只可见 N 张卡` 的退化告警、
`排队 … 才拿到单通道`（>1s）、wire 的重抽/抢占/坏签行、状态码节流告警）。逐行落点：
- `DataParallel 生效`：PPO（`remote/train_core.py`）与 BC（`worker/train/bc.py`）两处都删；「与单卡数值
  不可逐位比」的警告留在原地注释里，运行事实由开机横幅 `device=cuda-dp` 与 rl-config 承担。
- `update start`：三个 PPO 变体（`worker/ppo/{engine,goal,intent}.py`）一起删——同族同命，只删一个等于
  换条课程又出现。
- `让路合计`：`remote/bulk_sched.py::slot()` 的出口删除；`_yield_cur` **保留**——它同时是 S2「一条传输累计
  让路 ≤ `yield_total_budget_sec`」的输入，不是纯日志账。
- `prefetch` 摘要行：`remote/job_round.py::_flush_prefetch_round` 只剩 wire 传输行（真搬了字节才打）。
- `result POST ok` 与 `done — result accepted`：同一笔账已在 wire 行（`result=` 段 / `out=` 阶段）里。

**否决与否决理由**：① 「有活动才打」的降频（对 prefetch 零活动确实够，但另外五行是每次运行都有的，
没解决「云机日志全是它们」）；② 加 `--quiet`/env 开关——被抱怨的**就是默认路径**，且新开关 = 新漂移点；
③ 把被删的读数搬进 wire 行——那行会长到读不动（减噪的反面）；④ 只删 `[worker]` 前缀的、留 `[ppo]` 的那行——
用户贴的就是它。

**违反后果**：把「让路合计」当纯日志顺手连 `_yield_cur` 一起删 ⇒ 静默取消 S2 的累计封顶（每分片都停满单次
预算，把让路税加倍）；删行时顺手碰掉 backup 的 409/403「按成功丢弃」语义 ⇒ 一个赢家把输家炸成训练停腿；
再用「日志里有 DataParallel 生效」判「这轮是不是 DP」——该判据已退役，看横幅 / rl-config。

**落点**：`nn-training/remote/{train_core,bulk_sched,job_round,job_lifecycle}.py` ·
`nn-training/worker/ppo/{engine,goal,intent}.py` · `nn-training/worker/train/bc.py` · 测试：删掉三条只钉
退役行的用例（`tests/remote/test_bulk_sched.py` 的让路合计行、`tests/remote/test_soft_hold_prefetch.py`
的摘要行与它的「生产读者」守卫），两处留退役注记。
**指针**：`docs/nn/remote-transport.md` §53（S3f 行标退役 / 让路策略表）· §39（让路账，2026-10-06 续）。

### §2026-10-04-goalnn-worker-readable-name（2026-10-04，worker 身份 = 环境+连接方式；环境判据 = 平台包可导入性；不做重名消解但留观测守卫）
> 决策 `DECISIONS.md` §2026-10-04-goalnn-worker-readable-name。归档 2026-10-11（第二轮瘦身）。

- **背景**：dashboard PPO 贡献度的 worker id 是 `hostname:pid`——Kaggle/Colab 容器的 hostname 是平台
  随机串（`2f3dd8b0e0e2:4128`），既不表环境也不表连接方式。用户裁决六条：格式 `{env}-{link}`；历史 id
  原样不映射；纯自动名（不加 `--worker-name`）；环境判据 = 尝试读平台 secret；同一环境不会同时有
  多台云机 ⇒ 不做重名消解；`local` 不带 link 段。
- **备选与否决**：① 目录判据（`/kaggle/working`、`/content`）——否：用户裁决 ④ 点名用 secret 客户端
  （且 AI Studio 镜像也可能有 `/content`，目录判据会被 colab 吞掉）；② 真读 secret 值判定——否：
  判据与「key 有没有配」无关（`ImportError` 才是否定），纯 import 不发网络、不需要绕代理，顺带消掉
  第三份 `_platform_net_env`；③ hub 分配后缀 / 本地 hash 后缀——否：裁决 ⑤ 同环境单台，少一个协议
  字段就少一类兼容问题；④ 模块级 memo 缓存身份——否：`common/__init__.py` 层契约「无模块级可变状态」
  + `job_lifecycle` 拆分守卫「顶层零状态/禁 `global`」⇒ 改为 worker_loop 单次计算 + 显式下传
  （零隐藏状态）；⑤ 把旧 id 映射成可读名——否：裁决 ②（映射是猜的，会编身份）。
- **决定**：① 判据唯一实现 `common/env_probe.py`（纯函数）：env = `kaggle_secrets` /
  `google.colab.userdata` 可导入性（顺序 kaggle→colab→aistudio→local）或 `/home/aistudio`；
  link = offline ⇒ `o`、host ∈ `100.64/10` 或 `.ts.net` ⇒ `t`、其余 ⇒ `c`；`local` 无 link 段。
  ② `worker_tag(offline, hub_url)` 纯函数；生产三处调用点单次计算后显式下传（`post_result(worker_id=)`
  / `UploadTask.worker_id` / `report_job_failure(worker_id=)`），缺参回退。③ 零协议改动：hub 入账与
  dashboard 零改动（既有 `machineOf` 对新名恒等）；旧 worker `hostname:pid` 照旧入账、不映射。
  ④ 观测守卫：`hub/http_face.py::_watch_worker_source`——同名 + 异来源（既有 `attributed_source`）
  在 180s 窗口内 ⇒ 一行告警（60s 节流）；只观测，不改名/不入账。⑤ push 腿身份 `push:<id>` 不动。
- **违反后果**：重名消解会引入协议字段与升级顺序负担（裁决 ⑤ 明确不需要）；探测去调 getter ⇒
  绕代理/secret 副作用回来（且判据仍与 key 配置无关）；加 memo/模块状态 ⇒ 撞 `common` 层契约与拆分
  守卫；把 `local` 拼上 link ⇒ 违反裁决 ⑥；守卫改名/写账 ⇒ 观测面污染账本。
- **指针**：全文 `docs/nn/remote-transport.md` §66 · `docs/nn/console.md` §27 · plan
  `plan/worker-name-readable.plan.md`；回归 `tests/common/test_env_probe.py` ·
  `tests/remote/test_worker_name.py` · `tests/hub/test_worker_name_guard.py` ·
  `e2e/test_worker_name_ledger_e2e.py`。


**家族 J — 集群代码快照**

### §2026-10-10-goalnn-cluster-code-snapshot（2026-10-10，`code.zip` 打包时机从「每课首次 publish」上移到「集群会话启动」，锚 = 首个声明进程的存活期；用户指令）
> 决策 `DECISIONS.md` §2026-10-10-goalnn-cluster-code-snapshot。归档 2026-10-11（第二轮瘦身）。

- **背景**：同一 hub 上多课程各自打包 ⇒ 会话内改本机代码后开新课，共享 worker 池交替领到的 job 跑在
  **两份代码**上（shard 行宽 / METRICS_VERSION / 奖励语义都可能不同）。四个打包点全是 per-course：
  `trainer/loop_remote_job.py:252-259`（进程内去重 + 每课 job_root）· `trainer/bc_loop.py:346-347`
  （**每轮**重打、无去重）· `hub/queue_observe.py::shared_code_zip`（取「第一份存在的」，
  拿哪门课取决于 `--discover` 顺序）· `trainer/loop_export.py::_ensure_ts_code`（`ts_code.zip` 同族，本次未做）。
- **决定**：新增 `remote/code_snapshot.py`；快照落 `<repo>/tmp/.code-snapshot/`，**内容寻址**
  （`code.<sha12>.zip` + 最后原子替换的 `snapshot.json`）；启动期 `ensure`（`hub/boot.py` ·
  `run_rl_cluster.py --serve` · `run_rl.py`——**导出进程就是 run_rl 进程** ⇒ 集群全停时导出会重打并成为
  新锚）；消费期**只 `read`、永不换代**（PPO/BC publish 走 `published_code_zip()`，缺快照 ⇒ 回落
  per-course 打包 + WARN，**绝不**在 publish 里建锚；`shared_code_zip()` 首选快照、`course=` 不再影响结果）。
  锚 pid 死 / 命令行指纹不符 / 命令行读不到 ⇒ 下一个启动者重打（内容寻址 ⇒ 误重打同 sha、代价≈0）。
  **不做**源码新鲜度检测（用户口径：开发中的代码不能重打包，**重启才生效**）；不做 TTL。
- **配套（不可拆）**：§63 的包过期判据**代码维度换锚**（源文件 mtime → 「包内 `code.zip` 的 sha vs
  当前集群快照 sha」）——冻结语义下旧判据会把「改源码但不重启」误判成过期：作废 + 重导出来的**还是同一份
  代码**，白烧一次分钟级导出并让云机多等一段 404 等包窗口（导出失败支还会因为 `restorePackIfMissing`
  用 `renameSync` 挪回归档、mtime 保留而反复触发）。两个输入：控制台新增
  `bundles/snapshot.ts::readClusterSnapshot()`；包内 sha 由 python 旁挂 `<包>.meta.json`
  （`remote/bundle.py::bundle_meta_path`；跨语言常量 `bundles/marks.ts`）——**不给 dashboard 加 zip 依赖**
  （它零运行时依赖是刻意不变式）。快照不可知（没快照 / 锚已死 / 老包没 sidecar）⇒ 回落
  `newestCodeMtimeMs` 口径（保守：宁可白重导一次，也不放旧代码去云端）。
- **被否决**：TTL 过期；快照住 `nn-training/`；下沉 `pack_code_zip` 到 `common/`；源码 mtime 检测 +
  自动重打；内容寻址决定「是否重打」（内容寻址只管「字节的身份」）；给 dashboard 加 zip 依赖；
  导出进程另设一个「先 read 复用」钩子（与 run_rl 钩子同进程、语义互斥）。
- **违反后果**：让消费侧 `read` 触发重打（半死集群里新课悄悄换代码，正是本需求要防的）；把快照写回
  **固定名** `code.zip`（活着的消费者缓存 `path+sha` ⇒ 读到新字节却报旧 sha，云端 `ensure_code` 逐候选
  拒收且报错指向「传输损坏」）；快照落进被打包的根（会被 `pack_code_zip` 自吞）。
- **落地与门槛**：`nn-training/remote/code_snapshot.py` + 三处启动钩子 + PPO/BC/`shared_code_zip` 消费点 +
  `remote/bundle.py` 旁挂件 + dashboard 换锚；回归与门槛见 `docs/nn/remote-transport.md §79`；
  新依赖边已登记（`tests/helpers/remote_dag.py::LAYERS` · `test_hub_queue_split.py::ALLOWED_IMPORTS` ·
  `test_loop_remote_split.py::DELAYED_IMPORTS`）。

### §2026-10-10-goalnn-cluster-code-snapshot-ts（2026-10-10，`ts_code.zip` 并入集群代码快照——P1，承接 §2026-10-10-goalnn-cluster-code-snapshot）
> 决策 `DECISIONS.md` §2026-10-10-goalnn-cluster-code-snapshot-ts。归档 2026-10-11（第二轮瘦身）。

- **背景**：`code.zip` 冻结后，第四个打包点 `trainer/loop_export.py::_ensure_ts_code` 仍是同构的
  per-course 缺陷——TS 运行时 zip 落 `<job_root>/ts_code.zip` + 进程内缓存，而 `job_root` 是每课一份
  ⇒ 同一个 hub 上两门课的 rollout 可能跑在**两份 TS 运行时**上（`worker/iter_rollout.py` 靠这个 zip 跑
  rollout，`tools/sim/export-rl-rollout.ts` 的依赖闭包跨 `src/` + `tools/`）。P0 条目把它记为「本次未做」。
- **决定**：快照**一次打包产出两件**（`code.<sha12>.zip` + `ts_code.<sha12>.zip`，元数据加 `ts_zip` /
  `ts_sha256` / `ts_bytes`）；新消费口 `published_ts_code_zip()` 与 `published_code_zip()` **逐字同规**
  （快照优先 / 缺失回落 per-course 打包 + 响亮 WARN / **绝不建锚**）；`_ensure_ts_code` 改调它，延迟
  import 面从 `remote.hub_client` 换成 `remote.code_snapshot`（`test_loop_export_split.py::DELAYED_IMPORTS`
  同步换锚）。`_prune` 改成**按族**算保留窗口（两族混排会把刚打的 `code.zip` 挤掉）。
- **两条计划没写、实现补上的判据**：
  ① ts 打包是 **best-effort**（失败只 WARN + 该字段留空 ⇒ 消费侧回落）——hub/trainer 启动不接受
  「一个可选件打不出来就不起」，而 ts 回落的后果与改动前逐字节等价；
  ② ts 件的 sha **核验放在消费点**（`published_ts_code_zip`）而不是读面——读面每次调用已经要哈希
  1.4MB 的 `code.zip`，再叠 ~2.5MB 的 ts 就是给「两件都不看的调用方」白付，而它的唯一消费者每进程
  只被调一次（`_ensure_ts_code` 有实例缓存）。核验失败 ⇒ WARN + 回落（不把对不上 sha 的字节送云端）。
- **被否决**：ts 失败拖垮整份快照（启动代价）；在读面哈希 ts；给 ts 单开一套「缺失/坏」措辞分支
  （与 code 件同规即可）；hub 侧另建「共享 ts_code」端点（只有 job 级 `/jobs/{id}/ts_code`，由
  `publish_job` 按路径拷贝 ⇒ 指针跟着快照走）。
- **违反后果**：让 ts 回落静默（同一 hub 上两份 TS 运行时——正是本需求要防的）；把 ts 塞进 `code.`
  名字空间（两族保留窗口互相挤掉，`_prune` 不再能保证「当前那份不被删」）。
- **落地与门槛**：`docs/nn/remote-transport.md §79` 的「TS 运行时同族」段；回归 =
  `tests/remote/test_code_snapshot.py`（+6 例）· `tests/trainer/test_loop_export_split.py`（注入点换锚 +
  真跑回落支）；`plan/cluster-code-snapshot.plan.md §5.1` 记实现与计划的差异。

### §2026-10-10-goalnn-cluster-code-snapshot-ui-hatch（2026-10-10，快照的可见性（组件卡 sha 徽章）与逃生开关——plan 的 P2 + §8.3；承接 §2026-10-10-goalnn-cluster-code-snapshot）
> 决策 `DECISIONS.md` §2026-10-10-goalnn-cluster-code-snapshot-ui-hatch。归档 2026-10-11（第二轮瘦身）。

- **背景**：P0/P1 把 `code.zip` / `ts_code.zip` 的打包时机上移到**会话启动**（重启才换）之后，
  「本会话跑的到底是哪份代码」在控制台上**不可见**——而它正是这套冻结语义下最该被看见的一件事
  （改了 `nn-training/*.py` 而不重启 ⇒ 云端继续跑旧代码、本地毫无异常，只能靠人记住）。
  plan 的 P2（组件卡展示 sha）与 §8.3（逃生开关）各留了一个口子。
- **决定（P2 · 可见性）**：组件卡在**建快照的那个进程行**上贴一枚 `code <sha12>` 徽章
  （锚种类 → 行：`hub`→hubServer；`trainer`/`export`/`run_rl`→trainingLoop；**认不出 ⇒ 不贴**，不猜）。
  链路 = `bundles/snapshot.ts::readClusterSnapshot()`（只读元数据）→ `stateView.codeSnapshot` →
  `panels/ComponentCards.tsx::codeSnapshotBadge()`（纯函数，导出以便单测）。悬停给全量：zip 名 /
  完整 sha256 / 打包时刻 / 锚 pid 与存活；**锚已亡时文字不变、悬停点名**（它仍是本会话在读的代码）。
  `codeSnapshotDir()` 认 `BCITY_CODE_SNAPSHOT_DIR`（**与 python 侧同名同义**）⇒ 两侧可一起重定向到
  夹具，「控制台读的那份」与「trainer 建的那份」不会各读一处。
- **决定（逃生开关 · §8.3）**：`rl-config.json` 的 `rl.no_cluster_snapshot`（与 `slim` / `cf_*` 同规；
  **不进课程文件**——改课程文件会动 `course_fp`，直接触发 D14 血缘熔断）或 env
  `BCITY_NO_CODE_SNAPSHOT`。判据只住**读侧一处**（`read_cluster_snapshot()` 开头 ⇒ `None`）⇒ 所有消费点
  （PPO/BC publish、TS 运行时、hub `/code`、控制台的包过期判据）一起回落 per-course；**启动路径不分岔**
  （`ensure` 仍照常建一份、一次 ≈4s，但没有任何读者 ⇒ 语义就是禁用）。
- **被否决**：三条启动路径各分一支开关（会漏改其中一条腿 ⇒ 「只回了半条链」）；把徽章做成全局条
  （锚是**某一行进程**的事实，贴错位置等于告诉操作员错的锚）；给 `ensure_cluster_snapshot` 换
  `CodeSnapshot | None` 返回类型（20+ 处用例为一个调试开关付改造成本，且调用点本就都不用返回值）。
- **违反后果**：徽章贴错行 ⇒ 操作员对「哪份代码在跑」得出错误结论（比不显示更坏）；把「开关只在读侧」
  当成漏改而在启动路径又加一支 ⇒ 开关语义分叉（本条的判据就是「一处」）。
- **落地与门槛**：`docs/nn/remote-transport.md §79`（「控制台侧」+「逃生开关」两段）·
  `docs/nn/console.md` 顶部指针；回归 = `dashboard/tests/web-component-snapshot-badge.test.ts`（6 例）+
  `dashboard/tests/server-api-state-view.test.ts` 的快照投影（env 夹具 ⇒ sha12/锚/存活；坏 JSON ⇒ null）+
  `nn-training/tests/remote/test_code_snapshot.py` 的逃生开关两例（env 与 `rl.*` 两个入口）。


**家族 K — aistudio 传输硬化**

### §2026-10-11-goalnn-aistudio-transfer-hardening（2026-10-11，用户 2026-10-09 报障 + 现场 log；plan/aistudio-transfer-hardening）
> 决策 `DECISIONS.md` §2026-10-11-goalnn-aistudio-transfer-hardening。归档 2026-10-11（第二轮瘦身）。

- **背景**：aistudio（最不稳的那块云盘，走 Cloudflare quick tunnel）单 job 准备 95.2s，三笔**纯税**：
  预取白传 4.24MB / 0 命中（自己还排队 23.9s、让路 10 次）；让路税买不回控制面速度
  （`p0_p95=30.3s` 而 `p0_p50=1.1s`）；冷启动每会话白付 3.23MB（缓存根在 `/tmp`）。
- **备选与否决**：① **换链路**（named tunnel / tailscale / 国内中继）——否，**用户 2026-10-09 裁决**：
  quick tunnel 是既定事实，保留证据不保留方案；后果明写：链路是瓶颈时只省税、治不了病。
  ② **Range 续传 / 第二 bulk 通道 / 分块并行**——否：唯一浪费是 preempt 的 0.25MB 救不回来；
  「同一时刻仅 1 条 bulk」是硬不变量（§21 事故），要动必须先单变量实测。③ **更高压 payload
  （preset 3→6）**——否：已量（体积 −2.6~−3.0%、打包 +6.2s = 净亏）。④ **预取全局关掉**——否：
  其它盘不受影响，只做**会话内自适应**（`--prefetch-depth` 回退档保留）。⑤ **A1 白传按「挤走 + 入库
  未命中丢弃」计**——否：那样现场只有 ≈0.25MB，3MB 门槛**永不触发**；改「已下载但从未被 `take()`」。
  ⑥ **只用命中率判 A1**——否：会话首个 job 命中率**按构造 = 0** ⇒ 会把健康会话误杀；加最小样本。
- **决定**：只做传输层省税（A1 预取自停 / A2 让路自停 / A3 持久缓存根+容量上限 / B1 批量 blob /
  B2 控制面连接池 / B3 6s 预算 + 换连接重抽 / E1 准备段计时拆分）；**每条都必须可观测地关
  （一行原因）+ 有回退档**；`p0_p95` 的门槛从「降到 6s」改为「让路关掉后不劣化」。
- **违反后果**：关掉自适应而**静默**（不写原因行）⇒ 后人读成 bug；A3 给持久根却不做 prune ⇒ 无界增长；
  在 `job_lifecycle` 层再套一层重抽 ⇒ 2×2×6s 把预算账算穿；把 `payload/P2` 读成「关键下载」⇒ 证据方向反。
- **落地与门槛**：全文 → `docs/nn/remote-transport.md` **§80**（含标签口径 / 五条判据 / 回退档 / 未做清单）；
  回归 = `nn-training/tests/remote/` 的 7 个文件 107 例（`test_prefetch_adaptive` / `test_yield_adaptive` /
  `test_control_pool` / `test_blob_batch` / `test_cache_persist` / `test_train_core_split` / `test_notebook_runtime`）；
  **真机五条读数未取 ⟹ 本条的收益结论尚未成立**（未决行见 `docs/nn.progress.md` §3.1）。


---

> **第三轮归档（2026-10-11）**：`DECISIONS.md` 第四次瘦身把**仍带成篇正文、且正文 >6 非空行**的 **1** 条决策全文按主题落到本节（上一轮：三次瘦身切 >12 的 192 条 = 本节「第二轮归档」）。家族谱系**续上一张表**：沿用旧字母 = 同一族（链上含第一~三轮成员，全文在本节内），新族从本档下一个字母续编；只归类连线，结论引原文。`DECISIONS.md` 索引行末尾指针 = `docs/nn/remote-transport.md` §32「决策正文归档」· 锚 `### §<id>`。

**家族谱系（续上一张表，先后为时间序）**

- **家族 D｜hub 回灌 / 模式切换 / 离线接管**（8 条，2026-09-19～10-07）：`§2026-09-19-goalnn-offline-training-mode` → `§2026-09-26-hub-mode-restore-enabled-only` → `§2026-10-03-goalnn-auto-offline-handoff` → `§2026-10-03-goalnn-auto-offline-handoff-t6` → `§2026-10-03-goalnn-switch-mode-drops-jobs` → `§2026-10-03-goalnn-offline-seize` → `§2026-10-05-goalnn-offline-online-status-switch` → `§2026-10-07-offline-busy-gate-anchor`
  - 末条决定（原文节录）：三处，全是换判据、不加机制。① `_busy_locked` 的交接窗口锚从 `claimed_at` 换成**本次……

**家族 D — hub 回灌 / 模式切换 / 离线接管（续）**

### §2026-09-19-goalnn-offline-training-mode（2026-09-19，离线训练模式：启动选在线/离线 + 云端整段执行 + 补传归位）
> 决策 `DECISIONS.md` §2026-09-19-goalnn-offline-training-mode。归档 2026-10-11（第三轮归档）。

- **背景**（用户口径 2026-09-19）：「启动课程训练时，需指定 在线/离线 模式，缺省在线。在线模式下，使用 rollout 集群，每个 it 都需向云端 worker 传语料。离线模式下，支持下载任务包（课程配置、代码），上传到云端 worker 后自动跑完课程；也支持带特别标识的云端 worker 在线领取。写一个 `battle.offline.ipynb` 用于在云端执行离线训练任务；ipynb 里设置一个选项，是否实时把训练结果回传到 hub，不实时回传则任务完成后统一打包让用户手动下载后导入；ipynb 执行时先尝试连接 hub，能连通就从 hub 获取离线任务包，不能连通则等待用户手动上传。」
- **决定**："在线/离线"是**启动时的模式选项**（缺省在线），落成**课程级** rl-config 键 + hub 该课的模式：① 模式 → 键的换算只有**一处**（`dashboard/src/stack/specs.ts::trainModeKnobs`）：离线 ⇒ `courses.<课>.{rollout_src:'run', run_iters:-1}`（声明 + 段长），在线 ⇒ 撤掉离线标记（段长必删，课程级 `run` 也删，但**不**顺手清别的覆盖）；② 离线启动同时把该课 hub 模式置 offline（整段 job 只交给**带标** worker）；③ 「能领离线课」= worker **自报能力**（`X-Battle-Offline: 1`，`--offline`），不是课程绑定——带标 worker 仍领在线课；④ 补传的**归位键** = hub 在 `/jobs/next` 里下发的课程键（领活路径）或 `--hub-course`（全离线包路径，由 notebook 的 `CFG.course` 给），空 = 单课程 hub（此时不带这个键）。
- **为什么模式不写全局 `rl.rollout_src`**：那是所有课共用的默认面——用户在弹窗里只选了**这一门课**，落进全局就等于把全部课程一起拖进离线。故离线只写课程级键；`run` 也**绝不**进全局（`preset.ts` 用 `trainModeKnobs` 算出的全局面：算出 `run` ⇒ 置空不写）。
- **为什么在线要"撤标记"而不是只写新值**：`rollout_src:'run'` 与 `run_iters` 是**一对**；只留 `run` 不给段长在训练侧是配置错误（响亮拒跑），只删 `run` 留段长则是半状态。删段长 + 删 `run`（保留别的课程级覆盖，如显式写过的 `node`）才是"切回在线"。
- **为什么能力头不放在 worker 白名单/课程绑定上**：用户口径是「带**特别标识**的云端 worker 在线领取」，而 2026-09-19 R4 刚把「课程与 worker 节点正交」定案——按课程绑定会立刻回退那条。能力声明（"我能自己跑完整段"）也正好是判错方向明确的那种：低估只少一个 worker 领离线课（看得见：队列不降），高估会让只会逐轮的 worker 领走整段 job 并卡在那里（看不见）。
- **补传必须带课程键（本轮修的存量 bug）**：hub 的 `/offline/artifact` 要在多门课里定位这条腿（`locate_offline_course`），而补传体里原来**没有**可用的课程身份——`manifest.course_name` 是课程文件的 `name` 字段（`bc-c4-v3` 的 name 是 `bc-c4-v3-distill`），与 hub 侧的课程键（`<traj>/<课>/` 目录名）不是一回事。后果：**多课程 hub 下每一条补传都被 400「无法归属课程」拒掉**，节点侧补传**整体停用**（体是自己造的，重试不会变对）——训练照常，但控制台上段内进度永远是空的。修法是**生产者带上归位键**（不是 hub 猜）：领活路径由 hub 在 `/jobs/next` 下发（它本来就发了 `course`，只是没人透传下去），全离线包路径由 `--hub-course` 给。
- **否决项**：① 让 hub 在"体里没课程"时猜一门（单课程 fallback）——否，补传落到错课程上那条曲线**看起来完全正常**，只有事后对账才发现，比拒收危险得多；② 用 `manifest.course_name` 当归位键——否，与 hub 的课程键不是一回事（见上）；③ 让离线课也参与竞速广播——否，整段 job 广播 = 让每台带标 worker 各跑一遍完整课程；④ 给控制台另开一个「离线模式」开关与 R3-2 的在线/离线开关并存——否，同一件事两个旋钮必然漂开，R3-2 那个开关保留为运行期微调，启动模式是它的**初始值**。
- **违反后果**：把离线档的 `run` 写进全局 `rl.rollout_src` ⇒ 全部课程静默变离线；补传不带课程键 ⇒ 多课程 hub 下控制台永远看不到段内进度（且只有节点日志里一行 400）；按课程绑定离线 worker ⇒ 回退 R4 的"课程与节点正交"。
- **落地**：python —— `remote/protocol.py`（`OFFLINE_TASK_PACK_PATH` / `OFFLINE_CAP_HEADER` / `OFFLINE_CAP_VALUE` / `has_offline_capability`）· `remote/hub_server.py`（`claim_next(offline_ok=)` + 离线课永不竞速、`/admin/offline`、`/offline/task-pack`、`offline_progress()`、交领日志）· `remote/worker.py`（`poll_job(offline_ok=)` / `worker_loop` / `--offline` / 把 `/jobs/next` 的 `course` 透进 `run_plan_job`）· `remote/offline_deliver.py`（`course` 归位键，逐轮体与段末摘要都带）· `remote/run_loop.py`（`hub_course` 三跳透传 + `--hub-course`）· `remote/offline_boot.py` + `ipynb/battle.offline.ipynb`（取包三分支 / 实时回传开关 / 交付物打包）· `rl/{cli,loop_steps,loop_round,loop_round_steps}.py`（`--rollout-src run` + 段长解析）。控制台 —— 启动弹窗「训练模式 在线/离线」+ 课程级键与 hub 模式一起下发；总览行显示离线段内进度（`/admin/offline`，超 1h 无新产物变醒目）。
- **回归**：nn 侧 `tests/{test_offline_task_pack,test_offline_boot,test_offline_notebook,test_worker_offline_cap,test_offline_deliver,test_multi_course_hub,test_run_segment,test_loop_round}.py` + e2e `e2e/test_offline_training_e2e.py`（真 hub 进程：整段 job 发布 → 普通 worker 领不到 / 带标领得到 → 真 `OfflineDeliverer` 逐轮补传 → `/admin/offline` 读面 → 取包端点 200/404/401/越界）；控制台 `dashboard/tests/train-mode-offline.test.ts`（模式→键换算表 + 落盘 + 入口接线 + 读面解析）+ 总览面板离线段断言。

## 附：本文件旧编号对照（拆分前 `docs/nn.progress.md` 的 § 号）

旧 §18→§1 · 旧 §19→§2 · 旧 §20→§3 · 旧 §24→§4 · 旧 §39→§5 · 旧 §56→§6 · 旧 §58→§7 · 旧 §59→§8 · 旧 §60→§9 · 旧 §61→§10 · 旧 §62→§11 · 旧 §63→§12 · 旧 §70→§13 · 旧 §69→§14 · 旧 §71→§15 · 旧 §72→§16 · 旧 §74→§17 · 旧 §75→§18 · 旧 §92→§19 · 旧 §94→§20 · 旧 §104→§21 · 旧 §105→§22 · 旧 §109→§23 · 旧 §119→§24 · 旧 §129→§25 · 旧 §130→§26 · 旧 §137→§27 · 旧 §127→§28 · 旧 §128→§29 · 旧 §129→§30 · 旧 §130→§31
