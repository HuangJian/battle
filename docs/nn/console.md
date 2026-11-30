# NN 训练控制台集成 — 技术档案

> dashboard 侧：组件面 / 调度器视图 / 任务包与产物两条腿。
>
> **来源**：2026-09-23 由 `docs/nn.progress.md`（单文件 7.9k 行）按主题拆分；本节内编号
> 为本文件局部编号（倒序：新条目置顶、号大，`§1` 最旧），旧编号对照见
> `docs/nn.progress.md` 附录。每节内容拆分时**未改写**（只更新了内部交叉引用）。

> **指针**：任务包「是否过期」的**代码维度**判据于 2026-10-10 换锚（源文件 mtime → 「包内 `code.zip` 的 sha
> vs 当前集群代码快照 sha」，快照不可知才回落 mtime）——实现住 `src/server/bundles/snapshot.ts` +
> `actions/auto-offline-handoff.ts::codeFreshness()`；组件卡还在**建快照的那个进程行**上贴一枚
> `code <sha12>` 徽章（本会话跑的是哪份代码；`stateView.codeSnapshot` ← `readClusterSnapshot()`，
> 判据与呈现住 `panels/ComponentCards.tsx::codeSnapshotBadge`）。全文与理由见
> `docs/nn/remote-transport.md §79`（本节不重复）。

## §60 组件接管与一键重启：账本缺失 ≠ 没在运行（plan/dashboard-orphan-adoption，2026-11-29）

**报障**：旧 dashboard 留下的 self-node（8443）与 hub-server（8787）还活着，新控制台的卡片显示
「未启动」，点「启动」却回「已在运行」——界面永远不绿、UI 也停不掉它，用户被迫去命令行 kill。

**根因三处叠加**：① `componentViews` 的状态只看账本（`e ? … : 'stopped'`），健康探测为真也
表达不了「有实例在服务但没登记」；② 启动动作的两个「已在运行」早退分支不写账本（selfNode 没调
`syncSelfNodeLedger`、hub 完全没有接管），于是只有启动编排路径才会对齐；③ 对齐失败（拿不到 pid /
被别的条目认领）是静默的，卡片上没有任何解释。

**修法**（`status` 枚举不变，只加字段）：

- **状态说真话**（`api/views.ts`）：`alive ? 'running' : e ? 'exited' : 'stopped'`，并新增
  `managed / pidSource / startedAt / adoptable / detail` 五个字段。只在「running 且账本不认它」时
  现探一次身份（罕见现场，稳态零额外请求）。
- **身份自证**（新 `core/identity.ts`）：selfNode `/v1/ping`（补 `startedAt`/`entry`）、hub 新增
  `GET /admin/identity`（pid/启动时刻/role/token 指纹/configHash，**永不回 token**）、trainer
  锁 + 心跳**两把证据对上**才认。`reason !== null` = 有 pid 也不能自动接管。
- **取证不进请求路径**：身份探测住机群级 SWR（`FleetProbes.componentIdentity`，只对「健康为真」
  的组件探；视图经 `IdentityIO.lookup` 只读上一拍）。第一版是 `componentViews` 里直接 `await`
  `/v1/ping`，`server-api-course-switch.test.ts` 的 hold+guard 当场红（孤儿实例的 1.2s 超时
  把整帧压住，「切课秒开」当场退化）。代价：缓存没暖到的那一拍卡片只有「未接管 + 重启」。
- **trainer 的健康判据与接管判据同源**（`trainerServing()`）：账本 pid 活 ∧ 心跳不陈旧，**或**
  锁 + 新鲜心跳自证。第一版只改接管不改健康 ⇒ 孤儿 trainer 在卡片上仍是 `stopped`（健康表里
  直接缺席），点「启动」却回 conflict —— 死局只是换了个位置。只锁无心跳仍然**不**判为在服务
  （pid 可能已被复用），与 `probeTrainerIdentity` 的 conflict 一致。
- **启动 = 接管**（`actions/start.ts`）：健康早退分支改走 `stack/hub.ts::adopt{SelfNode,HubServer,Trainer}`
  写账本并回 `adopted/pid`；身份不可证 ⇒ `ok:false + code:'conflict' + canRestart:true`，
  账本一个字不动。预设编排遇 conflict **不中断**后续组件，最后汇总「N 个需要重启」。
- **一键重启**（`actions/restart.ts::restartComponent` + `POST /api/restart`）：身份校验 → 停旧
  （hub 先试 `POST /admin/shutdown`，超时/无端点才 `killPid`）→ 等端口释放 → 起新 → 账本，
  每步回 `steps`。**只杀验证过的 pid**（自报的未验证 pid / 端口上的陌生进程一律拒绝并说明）。
- **UI**（`panels/ComponentCards.tsx`）：未接管卡片给「未接管 / 身份不明」徽章 + 「接管」（= start）
  /「重启」（确认框展示 PID/启动时刻/影响面，展开显示步骤流）；已接管路径逐字节不变。

**被否决**：① 改 `status` 枚举（前端与历史用例大面积漂移）；② 拿端口占用者的 pid 当身份
（猜错就杀别人的进程）；③ 把 configHash 不一致当冲突（rl-config 是活文件，改过一次就把最常见的
现场逼成重启）；④ 给 sampler-agent 加 `POST /v1/stop`（它有 `/v1/restart` 交接语义 + 公网暴露面，
已校验 pid 的 SIGTERM 足够）；⑤ localWorker / cloudflared 自动接管（没有自报面，只给「未接管」+
「重启」）。

**验证**：`dashboard/tests/component-adoption.test.ts`（views 六种组合 / 启动-接管与冲突 / 跨组件
认领 / 孤儿 trainer 的健康与视图 / 真子进程重启 + 并发 409）；`nn-training/tests/hub/test_admin_identity.py`（指纹、鉴权、
身份源、shutdown 真退）；`test_hub_route_table.py` / `test_hub_admin_split.py` 同步。

**边界**：不做跨机器接管；不做「自动杀未验证进程」；cloudflared 的账本 pid 不回填（孤儿隧道仍按
「未接管 + 重启」，重建会换域名——这是 `tunnelReuse` 的既有铁律，不为一键重启破例）。

## §59 首页走势图越界：y 下界按全量算、上界按截取后算（2026-11-21）

**报障**：g9-def 的 eval 胜局耗时曲线冲出图形区，遮住下方指标表。

**根因**：`Hero.tsx::winTicksYMin` 按**全量** rollout 序列算下界（g9-def 实测 mn=5814 /
mx=32355 ⇒ 下界≈16177），而 `TrendChart` 内部按 `range` 截取后的可见点算上界（eval 实测
9457~16780 ⇒ 上界≈16780）。下界比大多数 eval 点还高 ⇒ `py(v)` 算出约 322px（绘图区只有
34px），加上 `.tc-trend__svg` 的 `overflow: visible`，曲线直接画到图外。

**修复**：

- `TrendChart` / `MultiTrendChart` 的 `yMin` 改为 `min(yMin, dataMin)`：按全量算出的量级建议
  下界只能压低到本图最小点，不得把点顶出绘图区；`yMin` 正常时原有的量级缩放效果不变。
- `.tc-trend__svg` 的 `overflow` 由 `visible` 改 `hidden` 兜底（hover 提示框是独立 HTML 浮层，
  不依赖 SVG 溢出）。

**验证**：新夹具用实测数字（yMin=16177 / 可见 9457~12000）先红后绿——修前 y=322.5，修后落在
[6, 40]；两个图表组件都覆盖，原有「yMin 正常时量级缩放」用例保持绿。dashboard 2214 pass、
根项目 2867 pass、四份 bundle 重建。

## §58 「全部升级」堵死后端事故的收尾：服务端异步 + CLI 并行（2026-11-21）

**报障**：点按钮后整个 dashboard 后端卡住几分钟——所有 API / 页面无响应。

**根因两条**：

1. `actions/nodes.ts` 调了同步版 `requestNodeUpgrades`（内里 `Bun.spawnSync`），而 CLI 逐节点发
   HTTP（每节点最长 20s）⇒ 占着事件循环 N×20s。原架构门禁只查 `src/server/**` 里有没有
   `spawnSync`，同步 spawn 藏在 `tools/lib` 就绕过了**字面**检查——精神上仍是同一条纪律。
2. 即便改成异步，CLI 内部仍是顺序 `for` 循环，总耗时还是 N×20s。

**修复**：

- `tools/lib/node-upgrade.ts` 新增 `requestNodeUpgradesAsync`（`Bun.spawn` + await，可注入
  `AsyncSpawn` 做单测）；action 改调它；架构门禁加一条**直接禁止 action 引用同步版**。
- `dist_upgrade_cli.py::run_spec` 改 `ThreadPoolExecutor(max_workers=min(N, 16))` + `map` 保序：
  总耗时降到最慢节点的超时；dirty 只探一次；入口拒重复 id（`_RESTARTS.seen` 同键并发写不安全）。
- 文本断言预算 1221 → 1222：新夹具是纯行为断言，但被口径 B 的「文件含 .py 字面量 ⇒ 全文件
  assert 计入」连坐，理由已写在基线旁。

**验证**：barrier 夹具钉住三个节点同时在飞（串行必超时）；异步测试验证 spawn 未 settle 时
Promise 仍 pending；dashboard 2211 pass、根 2984 pass、Python 全量 6630 pass / 0 fail。

## §57 nodes 页「全部升级」：一键让在线采样节点拉代码并重启（2026-11-21）

**需求**：节点统计表工具栏「返回顶部」左侧加「全部升级」按钮，点击后所有**在线采样节点**更新代码并重启。

**实现**：

- `DataTable` 加可选 `toolbarBeforeTop` 插槽（只 nodes 页传，其他表格零变化）；`NodeStats` 的
  `UpgradeAllButton` 挂这里，显示在线采样节点数，只读 / 探测未落地 / 执行中禁用；`window.confirm`
  二次确认——它明确告知「会中断正在跑的任务」。
- `app.tsx` 从 `/api/state` 的 `nodes[]` 筛 `online === true` 且非 push 的 id 传给面板。
- 后端 `actions/nodes.ts::upgradeOnlineNodes(ids)`：纯函数 `selectUpgradeTargets` 再校验
  （存在 / 启用 / 非 push），以**显式节点模式**调现成 `tools/lib/node-upgrade.ts::requestNodeUpgrades`——
  不传 `cfgPath`，否则 CLI 走全量扫描模式并忽略 `nodes`；`pingHash` 留空跳过 `current` 短路
  （已是目标版本的节点也重启）；`dirty: []` 跳过本地脏守卫（codehash 已以 self 部署版本为准），
  远端 agent 自己的脏树 / grace / 冷却护栏仍保留。
- 分支直接读 `.git/HEAD`（服务端禁同步子进程）；取不到就空 ⇒ 节点只重启不拉代码，消息里明说。
- `.github/workflows/dashboard.yml` 的 paths 补 `tools/lib/node-upgrade.ts`（ci-scope 门禁要求）。

**验证**：新增目标筛选 / 按钮状态 / 插槽位置夹具；dashboard typecheck 498 文件、全量
2210 pass / 0 fail，根 check 2981 pass / 7 skip / 0 fail，四份 bundle 重建。

## §56 `OPENING HARD CONSTRAINT FAIL` 改在源头修：体检把敌人流弹算成了教练违规（2026-11-21）

**纠错**：§55 把这条判为「唯一真问题、保留横幅」，下结论太快。查 `opening-controller.ts::centralBreached`：
控制器只把**计划要打的砖**（`planned=true`）消失算违规，敌人流弹 `planned=false` 只 trace 不 abort
（注释记着实测 5/5 超量都是流弹）；而 `export-eval-game.ts` 的体检无脑数**所有**消失的中央砖，
还把锁定 2×2 窗口（`windowAllowsCell`，放行 row 与 row+1）内的算进去。多报的是敌人和环境，不是教练。

**约定变更**：用户明确 codehash 现以 **self 节点部署版本**为准，本地改集内文件不再触发集群升级
（`.workbuddy/memory/MEMORY.md` 已更新，旧「本机脏则全员红」口径作废）⇒ 直接改源头，不必在 dashboard
加分类把真违规也一起藏掉；一度加过的 `scaffold` 分类已回退。

**修复**：

- `src/nn/opening-corridor.ts` 新增纯函数 `countCoachCentralBreach`：从消失的中央砖里剔除敌人拆的
  （`onTrace` 中 `planned=false` 收集）与锁定窗口内的两类；
- `tools/sim/export-eval-game.ts` 体检改调该函数，`onTrace` 始终挂上（原仅 `OPENING_TRACE=1` 才挂），
  trace 打印仍只在开关开启时输出；基地环 `ring` 判据不变。
- 真违规（教练计划拆的、窗口外的砖）仍然报警、仍然弹横幅——降的是误报，不是告警本身。

**验证**：新夹具先红后绿（2×2 窗口放行 row 与 row+1，别按单行算）；根项目 `bun run check`
2981 pass / 7 skip / 0 fail。

## §55 errors 页降噪补丁：504 / `busy=false` / `failedTasks.size=0` 不再冒充真问题（2026-11-21）

**报障**：首页告警坞反复弹「组件报错：N 条未处理」，逐条看却是自愈型事件。

**读数**（`GET /api/errors`，11:25）：24 条中 18 条 cloudflared 噪声已被折叠，剩下 6 条非噪声里 5 条是误报：

- 4 条 `[sampler-agent] /v1/result MISS … failedTasks.size=0`（count 2–81）——例行缓存未命中，行尾「零失败任务」里的 `fail` 被关键词扫描判成 error；
- 1 条 `persist worker closed … SIGTERM (was busy=false)`——`\bbusy\b` 命中 `busy=false`，从进程生命周期噪声误升级成 `capacity`；
- 账本里另有 6912 条 hub-server `504`（11:26:23 仍在发生），被通用 `5\d{2}` 规则归成 `remote-failure`，一旦进日志尾窗就弹横幅。
- 唯一真问题：`OPENING HARD CONSTRAINT FAIL`（关卡开场硬约束不满足），保留横幅不动。

**修复**（三处纯函数 + 各自夹具）：

- `src/server/api/error-classify.ts`：504 专用规则插在 `remote-failure` 通用 5xx **之前** → `transient-network`；`\bbusy\b` 加 `(?!\s*[=:]\s*(?:false|0\b))` → `busy=false` 落回 `process-lifecycle`。
- `src/web/view/log-view.ts`：零值涂改正则加 `[A-Za-z_]*` + `(?:\.[A-Za-z_]+)?`，覆盖 `failedTasks.size=0` 这类「字段名 + 零值」读数；非零读数仍照常报错。

**为什么这样修**：两类 noise classification（`transient-network` / `process-lifecycle`）本就有「默认折叠 + 不进告警坞 + 连续两拍缺席自动撤销」（`error-registry.applySweep`）。误报根因是分类/级别判错，不是撤销机制失效——不碰阈值、不动 ack、不给 UI 加静音开关。

**验证**：新夹具先红后绿（504→remote-failure、busy=false→capacity、MISS→error）；dashboard typecheck 496 文件无错、全量 2206 pass / 0 fail，根项目 `bun run check` 2979 pass / 7 skip / 0 fail，`build.ts` 四份 bundle 全过。

## §54 BC eval 也写机器健康账：节点页「今日贡献」不再漏掉手动 evalA（2026-11-13）

**报障**：`/nodes` 的采样节点「今天」窗口全为 0，但操作员手动点了几次 BC epoch 表的 `evalA`（`tmp/g2-classic35/evalBc.log`
有 4 次 n=700 的记录）。

**根因（两条，都指向同一本账）**：
1. `evalBcEpoch` → `eval_bc_once.py` → `bc_ingest.run_epoch_eval` → `worker/bc_eval.dispatch_bc_eval` 只把
   聚合行写进课程账本（`training_log.jsonl` 的 `bc_eval`），**从不写 `dist-agent-meta.jsonl`**——而节点页的
   窗口贡献/成功率/耗时的唯一数据源就是后者（`agent_meta` 模块 docstring 的调用者名单里也没有 BC eval）。
2. `scanPoolStreams` 只认 `tmp/X` 与 `tmp/X/traj`；`tools/sim/eval-course-ckpt.ts` 的独立 eval run（`<out>.run/`）
   虽然写了 meta，也被扫描层漏掉。

**修法**：`dispatch_bc_eval` 新增 `meta_path` 参数，每局结算后写一行机器健康账（成功
`{node, mode:"eval", it, stage, seed, ok:true, win, elapsedSec, ts}`；失败走 `record_eval_failed` 的
`{node, mode, it, stage, seed, ok:false, reason, ts}`）。两个调用点——手动 `run_epoch_eval` 与本地 BC 腿
`bc_loop`——都传 `jsonl_path.parent / "dist-agent-meta.jsonl"`（即 `tmp/<课程>/dist-agent-meta.jsonl`）。
`scanPoolStreams` 在 depth 1 额外下探 `.run` 目录（只收 meta、不下探更深），独立 eval run 的局数也进池。

**边界**：修复前已跑过的 evalA **没有 meta，无法回溯**（没有节点归属可恢复）；重跑一次才会上屏。节点 pill 的
「最近完成轮贡献」仍只认训练账本的 `rollout_end` / `iteration`（BC 课没有这两种事件）⇒ 它继续显示「—」，
**窗口内局数（`winEval`）与贡献度列表**则立刻有数。

**门禁**：dashboard 全量 **2121 pass** · `pytest nn-training/tests/worker/test_bc_eval_course_env.py`（7 pass，含
成功/失败两路 meta 断言）+ `test_bc_ingest_restart.py`（14）+ `test_bc_epoch_archive.py`（7）+ `test_bc_loop.py`
（40）· `mypy` 909 文件 / `ruff check` 五条改动文件全绿。

**现场验证（2026-11-13 12:13）**：修复后新起的一次 evalBc（it1 ep65）在 30s 内写出 137+ 条 meta；
运行中的控制台 `/api/pool?days=today` 立即从全 0 变成 `self 72 / dsw 35 / mac 24 …`（eval 列）。
独立 `.run` 流的 35 局在独立聚合里可见——**控制台进程需重启**才加载扫描层改动。

## §53 空闲自动停会话：hub 不可达 / 队列静默 ⇒ 云机会话自己收摊（2026-11-13）

**背景**：云机 worker 页按分钟烧配额。两种情况下一整段时间都拿不到活：① hub 不可达（隧道挂 / hub 进程停）；
② 整条 hub 队列静默（没有 pending、没有 in-flight）。用户口径：「云机 worker 启动或者完成课程训练后，如果
hub 不可达或者没有待训练任务，则自动关闭对话节省配额。」会话只能由**浏览器里的面板**停（停止键/Stop 都是页面 UI），
所以判决落在伴生脚本，事实面新增一个只读端点。

**为什么不从页面直接问 hub**：伴生脚本的 `@connect` 只有 `127.0.0.1`/`localhost`（它整份设计的前提 =「只跟回环
说话」），隧道域名与 tailnet IP 都不可枚举；hub 的 token 也不应该进浏览器的 GM 存储。所以判断留在页面，事实由
dashboard 现取一次（复用 `liveHub()`，与总览同一条腿）。

| 环节 | 接口 / 模块 | 口径 |
|---|---|---|
| 事实面 | `GET /api/hubQueue`（`api/hub-queue.ts::summarizeHubQueue`） | 逐课合成 `pending`/`inflight`/`pendingUnheld`/`heldLive`；`ok:false` = 没有 hub 应答（**不可知 ≠ 空队列**） |
| 判决 | `userscript/src/notebook-companion/app/idle-stop.ts::createIdleStop` | 静默满 10 分钟 ⇒ `empty`；连续 3 拍问不到 ⇒ `unreachable`；**在飞也算活**；自主盘的 `heldLive` 也算活 |
| 执行 | `boot.ts`（host / single 两条腿） | `panel.countdown(…, 60)` 可取消 ⇒ `stopNow()` / `stopSession`；`doc.hidden` 按预授权执行 |
| 证据 | `POST /api/notebookOp`（既有） | `idleStop:on/off/miss/quiet/due/cancel/stop`（`stop` 最后一行 = 成败 + 原因） |

**开关**：面板「空闲自动停会话（省配额）」，**全局**一个键 `bnc:idleStop`（不按页——停的是这台机器的会话；
Kaggle 的面板在外层页，按页只会让「外层开了里层不生效」变成坑），默认 false。

**边界**：① 一拍 = 60s 一次 `/api/hubQueue`（hub 侧 1.2s 超时，代价与总览同量级）；② 静默窗口 10 分钟是为
「两轮之间训练侧还没发下一份 job」留的余量，停前还有 60s 倒计时；③ 只在本页**开着**时生效（关掉页签就没人判了）；
④ 判据不看 cell 状态——队列静默与「worker 刚启动还没领到第一份」同形，都该收摊；⑤ **自主盘**（识别到
`battle.offline.ipynb` 训练 cell）整课在本机跑时 hub 队列全静默，必须把课程的 **live hold** 算成活，否则开训
10 分钟后会掐掉正在训练的会话；协作盘反之不看 hold（它领不到被 hold 压住的课），只看 `pendingUnheld` + `inflight`。

**门禁**：`cd dashboard && bun run typecheck && bun run test`（**2119 pass**）· `cd userscript && bun run check`
（typecheck 68 文件 / oxlint 0 / **345 pass** / dist 两份重建）。用例：`dashboard/tests/hub-queue.test.ts`、
`userscript/test/idle-stop.test.ts`、`userscript/test/idle-wiring.test.ts`（+ `config.test.ts` 的全局键）。

## §52 `stopOthers` 接成真命令：dashboard 中转，其它页 15s 内停会话（2026-11-11）

**背景**：`§2026-11-09-goalnn-offline-start-report` 只上报、不发命令（面板上写着「dashboard 目前只记录」）。
用户要求接成真命令——但浏览器跨页没法互停，dashboard 是唯一共用的会合点，所以由它中转。

**通道（不新增 op 语义，ack 就是一行 op）**：

| 环节 | 接口 | 触发 |
|---|---|---|
| 上报 | `POST /api/notebookOp`（既有） | 离线页训练 cell 开始执行，`offline:cell-start … stopOthers=1` |
| 派发 | 同上请求内 | dashboard 给**其它**最近 10 分钟有 op 写入的会话各记一条 `stop-session`，并往发起会话写一行证据 `stop:others targets=N/M site:session,…` |
| 取件 | `GET /api/notebookCmds?site=&session=` | 各页每 15s 一次（自定义头同 `/api/notebookHub`） |
| 执行 | 页面自己点「停止会话」 | Kaggle host 走 `stopNow()`（先 flush 再点外层 Stop）；Colab/AI Studio/魔搭走本页 `stopSession` |
| ack | `POST /api/notebookOp` 落 `cmd:stop-session id=<id> ok|fail …` | 同一行既是证据又是 ack：服务端把命令置 ok/fail，之后不再下发 |

**存储**：`<notebookLogsDir>/<site>/<session>.cmds.json`（与 `.ops.jsonl` 同目录、同寿命——`pruneNotebookLogs`
一并删）。同 id 后写胜出，单文件保留最近 50 条；写盘走 tmp + rename（读改写不会看到半截 JSON）。

**判据与上限**（`api/notebook-cmd.ts` 的常量，都是参数化入口）：
- 只停「其它 **PPO worker 页**」：发起会话自己排除在外；目标 = 会话**同时**满足 ① `.ops.jsonl` mtime 在
  **10 分钟**内（活着）∧ ② `.log` 尾巴（最近 **64KB**）里有 worker 标记 `[worker]` / `[worker-supervisor]`
  （`worker.py`/`bc_job.py`/`download.py`/`http.py` 的每一行都带这个前缀）。只搬日志的普通页、离线训练页、
  rollout 节点都不会被打（2026-11-11 用户口径：「只停 PPO worker 页，不误停正在搬运日志的普通页」）；
  单次最多 **5** 个目标（mtime 新的优先）；被跳过的非 worker 页计入证据行 `skipped_non_worker=N`；
- **幂等**：目标在命令 **TTL 15 分钟**内已有 pending ⇒ 跳过（同一轮 cell-start 被重放不会连点）；
- **fail closed**：站/会话非法、路径越界一律抛；过期 pending 不下发（页面几小时后醒来也不会被停）。

**分类判据的实测**：真实 `tmp/notebook-logs` 上——AI Studio worker 会话（8MB 日志）尾巴命中；`.1.log`
备份段与 `…-battle-offline-…` 会话不命中。日志缺席/读不到 ⇒ **fail closed 不停**（宁可不问，也不停一个
说不准的页）。排障口 `requirePpoWorker: false` 能放开成「全部活会话」（只给测试/人工排查用）。

**用户脚本侧**（`app/stop-cmd.ts`）：`session()` 为空（Kaggle host 还没跟 frame 握手）就不发请求——绝不拿
别人的命令停自己；同一 id 只停一次（内存集合 + 服务端 ack 双保险）；停不掉就 ack `fail` + 原因（绝不静默）；
网络错/坏 JSON 当这一拍没取到，下一拍再来。伴生脚本关掉（`config.enabled=false`）就不取命令。

**旧版本兼容**：没装新脚本的页不会取件 ⇒ 命令 15 分钟后自然失效（不补投、不重试到天亮）。

**验收**：dashboard `bun run typecheck` / `bun run lint` / `bun run test`（**2069 pass**，新增
`tests/notebook-cmd.test.ts` 15 条（含只停 worker 页、尾巴窗口、证据计数） + `prune` 应用到 `.cmds.json`）；userscript `bun run check`
（typecheck 65 文件 / oxlint 0 / **319 pass** / `dist` 重建，新增 `test/stop-cmd.test.ts` 10 条 +
接线守卫 1 条）。**未实测**：真实 Kaggle 页上「点 Stop 后 ack 是否在 15s 内出现」——需要浏览器里装新
`dist/notebook-companion.user.js` 后跑一次离线训练。

## §51 离线训练「开始执行」探测：判据三处静默 fail closed，补看门狗 + 读数（2026-11-11）

**触发**（用户）：userscript 加了「自主云机启动后停其它 PPO worker」，面板写着「训练 cell 开始
执行时上报 stopOthers；dashboard 目前只记录，不发停止命令」——要求查日志确认探测是否生效。

**结论：没有生效。** `tmp/notebook-logs/**/*.ops.jsonl`（57 个会话文件）里：

| op | 条数 | 读数 |
|---|---|---|
| `offline:detected` | **14** | 识别离线页正常；最近一条 11-10 23:10（北京） |
| `stopPpo` | **3** | 面板开关被点过（`on`） |
| `offline:cell-start` | **0** | 从未发生 ⇒ dashboard 也从未收到过任何 `stopOthers` 值 |

三个 op 是**同一提交**（`1413c6a0`，11-09 21:21）一起加的 ⇒ 不存在「装的是旧版」。今天的会话
`kaggle-…-offline-edit-1andil` 更是把窗口钉死：训练 00:09 起跑、07:33 失败、08:41 手动重跑，期间
host 侧还有 op（00:19 `saveAndClear`、00:21 autosave、07:50 `log:open`——最后这条是面板自己发的，
脚本在线），却一条 `cell-start` 都没有。

**三处静默 fail closed**（`app/offline-watch.ts`，每处都直接 `return null` 且不留读数）：

1. **基线采在「开始之后」**：`baseline` 在第一拍（已 exec）才采，只认「从这一拍往后输出继续变」
   ⇒ 前几秒没输出就永远错过；
2. **`busy` 依赖 Jupyter 状态栏**：`.jp-Notebook-ExecutionIndicator/.jp-StatusBar-ExecutionIndicator`
   在 Kaggle UI 上通常不存在 ⇒ `kernelStatus` 恒 `unknown` ⇒ `busyAlone` 永远 false；
3. **`target` 缓存永不失效**：页面重渲染换了 cell id ⇒ `cells.find(same)` 永远找不到 ⇒ 永久哑。

**落地**（同时上是「诊断 + 判据」两半，不拆开）：

- 证据改成**相邻两拍**的输出变化（不再比「起点」）；
- 新增**看门狗**：`others === 0` 且连续 `heldPolls=3` 拍执行、等满 `heldMs=3000` ⇒ 以
  `evidence=held` 上报。它只写 op、不下发命令，所以宁可晚 1s 也不永远不说；排队（别的 cell 在跑）
  仍**不**上报，原有不变量不变；
- `target` 连续 `missingLimit=3` 拍不在 `cells()` 里 ⇒ 清缓存重认（虚拟化滚出一两拍不会误重置）；
- 新增 `diag()` 读数（`execPolls / kernel / outLen / others / waitedMs / phase`）：
  `offline:detected` / `offline:cell-start` 的 detail 带上 `kernel=… outLen=…`；连续 5 拍执行却没
  上报时落一条 **`offline:watch-diag`**（一次执行周期一行，帧内与 single 两条腿都发，host/single
  都落 op）。下一次真实运行若还不报，日志会直接指出卡在哪一格。

**验收**：`cd userscript && bun run check`——typecheck 63 文件 0 错 · oxlint 0 · **308 pass** ·
`dist/notebook-companion.user.js`（+ `.debug`）重建。用例：`test/offline-watch.test.ts` 新增 Kaggle 形态（kernel
unknown + 输出恒空 ⇒ `held`）、相邻拍变化、排队不报、`diag()` 读数、重渲染换 id 后重认；
`test/offline-wiring.test.ts` 新增读数出口守卫（`offline:watch-diag` ×1 帧内 note + ×2 op）。

**未验证的部分**：真实 Kaggle DOM 上 `cellExecuting` / `outputText` 到底哪一格不成立——本地没有
DOM 快照，只能等下一次带诊断的运行（这也是先上读数的理由）。

## §50 云机 eval 行只在 `metricValues` 里带游戏读数：读侧一律快照优先（2026-11-11）

**触发**（用户）：自主云机训练时 eval 指标与本地集群跑的不一致——`o2-reflex` it300 本地评
（歼灭率 87.4% · 道具 0.39/0.91）正常，it290/295 云机评（歼灭率 8.4% · 道具 0.35/0.35）明显不对。

**根因**：云机补传的逐局 eval 行走 `remote/deliver_wire.py::slim_eval_row` 的投影 = 「白名单
顶层键 + 其余数值列进 `metricValues`」；本机 in-loop eval 写的是全字段平铺。`iters.ts` 的
`collectEvalSummaries` 只对 `BEHAVIOR_METRICS` 用了 `evalMetricValue`（快照优先），核心列仍
直读顶层 ⇒ 两条降级路径：① `enemyTotal` 缺席 → `resolveEnemyTotal` 关卡反查（classic 20 敌，
课程实跑 2 敌）⇒ 歼灭率 ÷10（669 杀 ÷ 8000 敌 = 8.4%）；② `powerUpsSpawned`（及 `puSpawn*`
分项）缺席 → 退回 `dims.loot` 比值，而 o2 系列的 `loot` 维恒等于拾取数 ⇒ 掉落被写成拾取
（0.35/0.35）。**读数本身没问题**：同期云机 eval winRate 78.5%、Σkills/ΣenemyTotal 83.6%。

**修法**：白名单外的列全部改走快照优先的取数口（`evalMetricValue` / `evalboard/ingest.ts`
的 `snapshotNum`），三处读者一次改完：
`collectEvalSummaries`（`enemyTotal` / `powerUpsSpawned`（含 `puSpawn*` 分项）/ `startLives` /
`playerHpRatio`）· `readEvalGames`（逐局弹窗的 `playerHpRatio` ⇒ 残血不再退成下限）·
`evalboard/ingest.ts::ingestEvalRow`（`enemyTotal` / `playerShots` / `enemyHits` / `playerHits` /
`stuckTicks` / `firstKillTick` / `cellsVisited` / `playerLevel` / `puSpawn*` / `puGot*`；
`enemyTotal` 之前对云机行恒落默认 20 ⇒ A 层 `killCompletion` 也是 ÷10 的假值）。
历史行不必重传：修读侧一次就够，云机段那 60 轮的旧行读数同时恢复。**不改** Python 白名单
（这些列已随 `metricValues` 到达，再平铺一份 = 双份体积），也不在 hub 合并时改写行（补传
与导入两条腿共用同一份账本，改写会把「账本 = 写端原样」这条口径打掉）。

**验证**：`dashboard/tests/server-iters-eval-wire-shape.test.ts`（平铺行 vs 独立重实现的投影行
必须聚出**同一份** summary 与逐局行；未修前 killRate 0.05 对 0.5、残血 213 对 132）+
`dashboard/tests/evalboard-ingest.test.ts`（快照列不落默认 20/0；白名单列仍走顶层）。
真账本回放 `tmp/o2-reflex`：it295 83.6% · 0.35/0.89、it290 84.5% · 0.36/0.92（与 it300 本地
87.4% · 0.39/0.91 同带）；真云机行的 `ingestEvalRow` 现在给出 `enemyTotal 2 / playerShots 8`。

**教训**：白名单投影与读侧聚合是一对契约，**先看白名单，再看读侧**——任何新进聚合的逐局列
要么进白名单，要么必须走 `evalMetricValue`；漏一列得到的是静默的 10× 偏差，不是报错。

## §49 停课顺手清本课锁（2026-11-07）

**指针**：用户口径「首页点停课时，把对应课程的 lock 清理掉」——`stopCourse` 现在调
`actions/course-lifecycle.ts::pruneStoppedCourseLocks`：陈旧锁/共享 trainer 正常持有 ⇒ 删，
别的活进程持有 ⇒ 不动 + 回执点名（fail-closed）。删活锁的安全网在训练侧：serve 每步执行前
`loop_serve.py::_ensure_course_lock` 重取（本进程已持有 ⇒ 零写盘；被外活进程占 ⇒ 该课
ABORT + `SKIP_KIND_LOCK`，持有者死自动复活）。全文与验证见 `docs/nn/training-stack.md §70`。

## §48 动作结果浮层悬停停表：读的时候不被抽走（2026-11-04）

**触发**（用户）：「当鼠标悬停在 dashboard 页面右上角的提示信息上时，信息窗口不要自动关闭。」

`Flash`（`src/web/components/Flash.tsx`，固定右下角，ok/bad 两色）原来是无条件
`setTimeout(onHide, 8000)`——浮层里常是失败原因与下一步指引，8s 不看人在不在照样走完，
鼠标正停着读/选字时会被抽走。

**做法**：组件本地态 `paused`，容器 `onMouseEnter` 置真、`onMouseLeave` 置假；计时 effect 在
`!flash || paused` 时直接返回（不是建了 timer 再取消）。**移开后重新给满 8s**（不续剩余那一段）：
浮层是通知不是倒计时进度条，「只剩 0.2s」比「再读 8s」更意外。浮层消失（✕ / 到点）时 `paused`
归零——指针留在原处不会补发 `mouseleave`，不清会让下一条浮层永远停在暂停里。手动 ✕ 语义不变。

**回归**：`dashboard/tests/web-flash-hover.test.ts`（SSR 形状 + 源码接线）。本仓无 DOM 夹具，
「悬停 10s 不消失」这类真交互 SSR 断言不到（README「测试分层」同款告诫），靠源码锚点守接线。

**位置**（同日后续要求）：浮层从右上角移到右下角——`.tc-flash` 的 `top:14px` 改 `bottom:14px`，
`right:14px` 不变；悬停与 8s 口径不受影响（原话里的「右上角」是移动前的描述）。

## §47 趋势图只画已结算轮：eval 未结束的 it 不画点（2026-11-04）

**触发**（用户）：「一个 it 的 eval 未结束时，其指标不要在趋势图里绘制。避免错判。」
半轮的点（rollout 刚收官、等 PPO/eval）与 eval 口径不可比，画上去会被当成趋势拐点。

**判据**（`iters.buildIterRows` → `IterRow`，`view/series.ts` 消费）：

- `pendingPpo`（既有）= 只有 `rollout_end` 行 ⇒ 采集刚收官，PPO 与 eval 都还没回；
- `evalInFlight`（新增）= `eval_log.jsonl` 已有该 it 的逐局行、但没有结算过的 `eval_summary`
  （迟到评估 / 评估窗口仍在跑）。`evalWins` / `evalSummaries` 两个 map 本来就在手边，不额外扫盘。

`metricSeries` 先过滤 `pendingPpo || evalInFlight` 再排序出序列 ⇒ Hero 六张图与「比较课程」图
（服务端同一函数）口径一致。**指标表不过滤**：那是实时观察口，`PPO 中` 徽标已标明半轮；
两处口径不同是刻意的。eval 结算后同一轮自动重新入图（过滤的是状态，不是永久丢点）。

**被否决**：只过滤 `pendingPpo`（迟到 eval 仍会画出未结算点）· 在渲染层逐图过滤
（六张图 + 比较图各写一遍，迟早漏一张）· 指标表一起过滤（丢掉实时观察面）。

**回归**：`dashboard/tests/trend-settled-rows.test.ts`（4 例：服务端标记 / pending 窗口 /
过滤与对齐 / 结算后回图）。

## §46 侧栏课程过滤：系列名即子串、当前课不被滤走（2026-11-02）

**触发**：用户报障「侧栏下拉框从 300 多门课程里找目标课很麻烦」（`discoverCourses` 上限 500，
curricula + tmp 账本 + 备份库三源合并后 259 门起步），要求至少能按系列名过滤。

**做法**：侧栏「当前课程」上方加一个过滤框（`id=courseFilter`，`type=search` 自带原生清除键），
纯函数 `view/course-filter.ts::filterCourses` 出候选：

- 过滤词 = 空白分隔、小写；多个词 **AND**（`z4 pick` ≡ `pick z4`）；
- **系列名不另建表**：系列 = 课名第一段（`z4-pick-approach` → `z4`），本身就是子串 ⇒ 输入 `z4`
  命中整个系。第二份系列清单会随新课漂移（白名单漂移是本仓踩过的坑）；
- **过滤 ≠ 切课**：`pinned`（当前查看课）不命中时补在候选首位并标注「（当前 · 不匹配过滤词）」，
  `hits` 只计真命中。否则 `<select value>` 的 option 被滤掉后浏览器会把显示换成第一项，
  看起来像课程被切走了；
- 计数行只在有过滤词时出现：`命中 3 / 259 门` / `无匹配（共 N 门）` / `无匹配 · 仅保留当前课`；
- 过滤词只存组件本地态（不落 localStorage）：刷新回全量，避免上次的词把新开的课藏起来。

**接线**：`shell/Sidebar.tsx`（DOM 序 过滤框 → 计数行 → `courseSel`）；`view/index.ts` 再导出。
**回归**：`tests/web-course-filter.test.ts`（纯函数 + SSR 接线，锁「首帧仍是全量」「在训标记不变」）。

## §45 「残血」口径订正：单命满血归一 + 剩余命按满额（2026-11-02）

**触发**：用户报障 `z4-pick-approach`（课程 `lives: 3`）首页残血列 rollout ≈10%、eval <5%，
「三命关胜局剩三命应该 >200%」。

**根因**：① eval 逐局行不带 `startLives`（只有 rollout 单局 manifest 有）⇒ `iters.ts` 一律按
1 命算（同一条 bug 把 eval 的「承伤/杀」% 也放大了 3 倍）；② 公式 `剩余命数 × 满血 − 整局承伤`
把「阵亡前那条命的扣血」扣了第二遍（`playerDamageTaken` 跨命累计），分母又取「剩余容量」
⇒ 结果永远 ≤100%。

**修法**：`残血 hp = (剩余命数 − 1) × 满血 + 当前命 hp`，`% = hp / 单命满血`；`startLives` 行内缺
⇒ 读课程 `lives`；当前命 hp 优先 `playerHpRatio`（eval 行全有），rollout 无此字段 ⇒
`满血 − 整局承伤`（下限）。`ACTUALS_SCHEMA_V` 4→5。实测 eval it275 `1.7% → 140.9%`、
rollout it278 `14.9% → 81.8%`（下限）。

**边界**：rollout 逐局画像补 `playerHpRatio` 才能精确（exporter 在 codeHash 覆盖集内，开课中途
不热改）。决策 `DECISIONS.md §2026-11-02-console-residual-hp-per-life`。

## §44 Notebook 伴生脚本：跨域子帧搬运 + 单写者租约（plan/notebook-userscript，2026-10-30）

**触发**：Kaggle 的 notebook 跑在跨域 iframe（`*.jupyter-proxy.kaggle.net`），外层 `www.kaggle.com` 拿不到
它的 DOM；训练日志只能人肉回看。伴生 userscript 把 cell 输出增量搬到本机 dashboard，并可在面板一次性
「保存并清空」。

**服务端**（`dashboard/src/server/api/notebook-log.ts`）：`POST /api/notebookLog` 是第二个 typed POST（自定义头
`X-Notebook-Companion: 1` + 端点自读 512 KiB 上限），`GET /api/notebookLogs` 只列会话；日志页复用虚拟键
`/log/notebook:<session>`，不新增 Component。协议 v2：`writer` 是 fencing token，单写者租约 180s；409 分
`writer-conflict` / `stale-epoch` / `offset-mismatch`（带 `{seq, chars, tail}` 让客户端续写，不重发历史）；
append 幂等（同 seq+offset 直接 200），clear/rotate 两阶段 + 启动回滚未提交尾巴。落盘前 `redactSecrets`，
轮转 + 7 天 prune；搬运请求走 `guard({activity:false})`（5s 一条不算「有人在看」）。

**客户端**（`userscript/src/notebook-companion/`）：frame 侧只观察 `.jp-OutputArea`（输入区打字不标脏），
尾锚 diff（尾部 256 字符 FNV）→ 48 KiB 分块；确认后才前进，网络错误下一拍同 seq 重发，400/413 永久停发该 cell。
host⇄frame 用 per-attach nonce（attach 只认 parent + kaggle origin），面板经桥下发保存/折叠/滚动/停会话。
自动清空有「最近 10s 有交互」闸与积压闸：`saveAndClear` 只要 drain 不全就**拒绝清空**。探测模式只留
origin+pathname（`?session=` 是 JWT，绝不入日志）；Colab/AI Studio 仅骨架，命令明确 `{ok:false}`。

**边界**：Gate 0（注入/握手/回环）已人工通过；W4 定时器 UI 与 W5 探测入口/双站点适配器尚未接线；
真实 Kaggle 上的按钮点验仍需操作员开浏览器。计划 §14、决策 `DECISIONS.md §2026-10-30-notebook-userscript-w1-w5`。

**2026-10-30 修（多开页签 / 「打开日志」报未知组件）**：日志键先用 `decodeLogKey` 从 URL 编码里解出来
（`encodeURIComponent('notebook:<session>')` 的 `%3A` 不是组件名），页面与 `/api/log/*` 两条路由都改；
会话名尾加**页面标签**（frame 侧 `bnc:pageTag`，`sessionStorage` 按顶层标签页分区）⇒ 同一 notebook
多开页签各有各的日志文件、不再互相 `writer-conflict`；host 从 bridge 的 `ready/status.session` 采纳
这一页的键，面板上直接显示 `日志 notebook:<session>`。旧的无标签会话不再续写，7 天 prune 自然清掉。

**2026-10-30 W4 接线（定时启停）**：host 侧 `app/scheduler.ts` 把任务存 GM（`bnc:tasks`），occurrence
claim 存 `bnc:occurrences`（1s 沉淀窗后转正；claim 后不重试）；20s 墙钟轮询 + `visibilitychange` 立即补
一拍，`run-*` 迟到 10 分钟、停止按 `stopGraceMs`。面板「定时」组只设**下一次**（不设重复日期）：24 小时
制 `HH:MM`（早于现在 = 明天）+ 动作（运行选中 cell·运行全部·停会话·中断内核），执行一次即从任务表移除；
`run-cell` 的目标在创建时捕获（uuid/index/前 200 字符指纹），执行时指纹不符不跑，目标 cell **顶部挂醒目
徽标**（帧内渲染，amber 横幅 + 整段描边，虚拟化后由 observer 补回）；到点前 10 分钟起面板提示区
每秒刷新「距…还有 M:SS」；添加停会话必须先勾确认。host 还会自动点掉 Kaggle 的「是否仍需编辑 /
配额超限」弹窗：只认 `Continue editing` / `Continue working` 两个文案（「Turn off TPU」绝不点），
每弹窗一次 + 1.5s 冷却（`app/auto-continue.ts`）。停止走**外层** `Stop session`（先 drain，失败也停但写日志）；到点可见
时 10s 倒数 + 取消，后台页按预授权执行；浏览器关掉就不跑（用 Kaggle 原生 Schedule 才是关页面可跑）。

## §43 云机轮的窗口/分关读数：控制台**零代码**，同一条读面（2026-10-28）

**触发**：`docs/nn/training-stack.md` §46（云机 rollout 支持轮换）。此前云机轮在控制台上
「窗口 / 各关进度」两列恒为 `—`：产物行走 `remote/artifacts.LEDGER_FIELDS`，而那张搬运表���收
`rotation` / 分关账 —— 同一条曲线两条腿不可比。

**决定**：**不改 dashboard 任何代码**。云机侧把两个键按**本机腿同一形状**写进产物行：
`plan_run._row_extra` → `rotation`（`event_from_recipe`，§42 那个解析器的原形）+
`volume_stage_stats`（`worker/stream_collect.stage_stats()`，与 `trainer/loop_volume` 的收官账同键：
`rule`/`quota`/`halted`/逐关 `collected`·`games`·`est_s`·`cap_games`·`shortfall`）；
`LEDGER_FIELDS` 两个新行把它们搬进账本 ⇒ `parseIterRotation` / `parseIterVolume` 原样命中。

**云机轮会多出来的读法**

- `est_src = "plan"`：分关 est 是**导出时钉进计划**的（节点没有 hub jsonl 现算），不是 `learned`/
  `trailing`——同列不同值不是 bug。
- `mode = "off"` + `override: "off"`：笔记本 `CFG["rotation"]="off"` 把窗口降级成全关采样。
  UI 上就是「35/35」+ 原文 `off`，不需要新组件；原始账本行里 `override` 一格是审计锚点。
- 旧产物行/未开轮换 ⇒ 两格**不存在**（不是 null/0）⇒ 照旧显 `—`。

**不做**：控制台重算云机窗口（拿不到配方 + rotate_seed）；给 `off` 做专用横幅（原文 `off` +
窗口 35/35 已经能读出来）。

---
## §42 「采集窗口」面板与两列：窗口/分关进度从账本搬运，不重算（2026-10-28）

**触发**：`plan/it-stage-ratation.plan.md` §9（用户口径「每轮窗口与各关进度可见」）。写侧全文见
`docs/nn/training-stack.md` §45；本节只讲 dashboard 侧的四个决定。

**读面**：`server/iters.ts::parseIterRotation` / `parseIterVolume` —— 把 `iteration` / `rollout_end`
事件的 `rotation` 子字典与 `volume_stage_stats` 搬成 `IterRow.rotation` / `.volume`
（+ `.capped` ← `transitions_capped`）。additive：缺键 ⇒ null，老账本行零变化（先例 `parseIterWire`）。

**为什么不重算窗口**：窗口 = `(rotate_seed, it)` + 课程配置的纯函数，而这两样控制台都没有
（`rotate_seed` 只在 `run_start` 行里，课程文件又可以在跑后改）⇒ 重算等于造第二条真相，还会在
「改了课程文件但没重启」时显示一个**不是**当时采样的窗口。所以读面只搬运。

**上屏**：`view/rotation.ts`（展示纯函数：`windowText` / `stageRangeText` / `volumeText` /
`metStages` / `volumeTitle` —— 两处渲染器共用一份文案，先例 `metric-columns.ts`）+
`panels/StageRotationPanel.tsx`（`/metrics` 页顶部）+ `MetricsTable` 两列
（列模型进 `view/metric-columns.ts`，**不**进 `MAIN_ROW_KEYS`）。面板三块：最新一轮读数 ·
逐关表（收到/达标线/局数/硬顶/est/缺口） · 最近 12 轮窗口一览。

**空态与诚实**：无轮换且无分关读数 ⇒ 面板整块不渲染（老课程页零变化）；缺哪一格显 `—`
（0 在配额语义里是「真的没采到」，不能拿来冒充「没有数据」）；云机/离线轮没有分关账 ⇒ 面板只出
窗口那一行（成因见 `docs/nn/training-stack.md` §45「不做」）。

**被否决**：① 进首页六轮速览表（`MAIN_ROW_KEYS`）—— 速览表要横向空间，而这两列只在开了动态
采集（`target_transitions>0`）/轮换的课上才有读数；② 新开一页 `/sampling` —— 逐轮读数本来就该与
逐轮指标同屏（同一门课的同一个「轮」，另起一页要把这个共同维度复制一遍）；③ 控制台解析云机轮报的
`volumeTopup` 形状 —— v1 轮换到不了云机，多养一种形状不划算（真要用时见 §45 的三处搬法）。

---
## §41 端口探测必须带上界：`portOwnedBy` 的 connect 兜底会把「没人听」等成挂死（2026-10-20）

**触发**：`dashboard/tests/training-port-reclaim.test.ts` 的「真监听」第三条恒红
（`portOwnedBy（真实监听进程） > spec.ownsResource = 「新进程确实持有它要独占的端口」`）。
修 `freePort()`（connect 探测 → **bind 探测**，见该文件 `portFree`）后仍红，因为挂的是**生产代码**。

**链**：`proc.ts::portOwnedBy(pid, port)` 在 `portOwnerPids(port)` 为空时退回 `portListen(port)` 再确认一次
——而 `portListen` = `Bun.connect`，它默认「没人监听 ⇒ 立刻 `ECONNREFUSED`」。
在**丢回环 SYN** 的主机上这个前提不成立：探针实测 `Bun.connect` 到闭端口 **>6s** 不返回，
`portOwnedBy(pid, 闭端口)` **>5s 挂死**。受影响的不止这个函数：`portListen` 是所有「就绪 / 归属 / 空闲」
判断的代理（`specs.ownsResource`、`slots.allocateSlot` 的槽位探测、`stack/hub` 的就绪复核、
`stack/smoke`、`launch/cli` 的占用扫描）——一处挂死就是控制台侧的一条链停摆。

**决定**：`core/net.ts::portListen` 加**上界**（`PORT_PROBE_TIMEOUT_MS = 500`，可传第三参覆盖）：
`Promise.race([probe, 超时])`，超时按 `false`；**超时之后才连上的那一份连接仍然 `end()`**（超时只意味着
「这次不算数」，不许漏 socket）；`finally` 里清 timer。

**为什么 500ms 是安全的**：回环上真在监听的 socket 由**内核**直接回 SYN-ACK（不等 `accept`），握手是
µs 级 —— 500ms 是三个数量级的余量；而「没人听」与「内核丢 SYN」两个真相的正确答案都是 `false`。
所以这条上界不改任何判据，只把「永久挂起」换成「有限等待」。

**被否决**：① 只在测试里打桩 `portOwnedBy`（绕过被测函数，等于删掉这条覆盖）；
② 给 `freePort` 之外再写一个“快速失败”专用探针（把同一个真相做成两份）；
③ 超时时当 `true`（“不判死”）——`owners` 为空已说明没人持有，再判 true 会让监控器把**僵尸**认成新进程。

**读数（同一台 Linux 沙箱）**：该文件 12 pass / 3 fail → **15 pass / 0 fail（1.7s）**；
`bun run test` 全量 1783/3（157s）→ **1786 pass / 0 fail（21.6s）**；`typecheck` / `oxlint` / `oxfmt --check` /
`build.ts` 四份 bundle 全绿。

决策 → `DECISIONS.md §2026-10-20-goalnn-port-probe-bounded`。

## §40 单一常驻 trainer：准入闸 + 心跳判死 + 两条横幅（plan/single-resident-trainer，2026-10-17）

**现场**：`trainer/run_rl.py` 一个人背四种角色（常驻训练 / 冒烟 / 导出 / 预采），而常驻写者只允许
`run_rl_cluster.py --serve`（一个进程服务所有课程）。per-course 常驻进程与 serve 抢同一批 traj/账本/权重
（2026-09-06 双 trainer 并行写同一 traj 事故的同类面），还绕过控制台的开课三件套（2026-09-21 事故）。
更阴的一层：**serve 卡死时进程还在**——`nextExitFailures` 只看 pid 死活，组件卡照绿，全课停摆而没人知道。

**S1（闸 + 自报）**：`worker/trainer_gate.py` 判据 = **没有任何一次性标志** ⇒ 视为常驻 ⇒ 拒启
（与 `--course` 无关）；拒启消息必给替代——否则操作员只会去找 `--force`，而 `--force` 是锁抢先、
过不了闸（闸在锁之前）。~~逃生舱 `--allow-detached-trainer` 放行后**自己报**进
`tmp/trainer-detached.json` ⇒ 控制台 `warn` 横幅~~ —— **2026-10-17 S3 已退役**：常驻训练分支从
`run_rl.py` 删掉之后那条旁路无处可去（横幅数据源会永远为空），于是「旗标 + 自报文件 + 读面 + 横幅」
四件一起删（**不要加回来**：它只会是一条「让操作员以为在跑训练、实际什么也没跑」的假动作）。
S3 之后 `run_rl.py` = CLI 壳（解析 → 分流到 `trainer/once_shot.py` 的三条一次性腿 / 拒启）。
为什么当初不做「每拍扫锁」：读锁 pid 判不出身份，核命令行要起 `wmic`/`pwsh`（~0.5s/次 × 185 门课）。

**S2（心跳 + 判死）**：写侧 `worker/trainer_heartbeat.py` = **独立看门狗线程**（先例 `eval_heartbeat.py`），
每 5s 原子写 `tmp/trainer-heartbeat.json`（env `NN_TRAINER_HEARTBEAT`）。为什么不挂「每拍」：serve 是
单线程，一次 `sup.step()` 之内可合法阻塞到 +3600s（预采 join / PPO 让位 / 引擎冷启动）——写点挂在拍上
会把**健康进程**写成陈旧。读侧判据只住一处：`dashboard/src/core/trainer-heartbeat.ts::heartbeatVerdict`
（`fresh` / `stale` / `unknown`），三处消费（`specs.ts::trainerServeSpec.healthy`、`api/views.ts` 组件健康、
`/api/state` 的 `trainerHeartbeat`）共用同一判决。

**四条「不判死」**（误杀比漏报贵：杀一个在写盘/等 PPO 的活进程 = 重跑一轮）：文件缺失/坏 JSON ·
`hb.pid ≠ 账本 pid`（冒烟预演占**同一个** `trainingLoop` 槽）· 判据上线前启动的 serve
（`HEARTBEAT_SINCE_MS` 一次性兼容窗）· 启动宽限 120s。`stale` ⇒ 告警坞一条 `err`
（`trainer-stall`，指引「组件卡 trainingLoop 停止→启动」），**不自动重启**——恢复路径（停/启 + 子树清理）
早就存在，缺的只是「有人知道要按」。

**判据**：`dashboard/tests/trainer-heartbeat.test.ts`（判据真值表 + 真账本/真心跳文件驱动
`trainerServeSpec.healthy()`）· `web-alert-dock.test.ts`（stale ⇒ 1 条 err、fresh ⇒ 0 条、ack 后不重弹、
新 ts 必重弹）· `server-api-state-view.test.ts`（两次快照逐字段相同 ⇒ 只读盘、控制台重启不丢）·
`nn-training/tests/worker/test_trainer_heartbeat.py`（环形/原子/env/写失败不阻断）。
决策 → `DECISIONS.md §2026-10-17-goalnn-single-resident-trainer`；计划 → `plan/single-resident-trainer.plan.md`。

## §39 组件错误登记表：五处散落的错误收进一张表 + 首页入口 + `/errors` 详情页（plan/component-error-registry，2026-10-16）

**现场（本节的由来）**：TrainingLoop 缺 BC 参考 ⇒ boot 崩溃，而**只有翻日志才知道原因**——进程不在、退出看护只记
「退出」、错误内容零出口。同类缺口一共有五处（本机组件日志尾 / hub 的 `fail.json` / 账本 `job_failed` / 节点
`lastError` / 退出看护），**没有任何一处能回答「现在有哪些错、同类出现几次、谁还没处理」**。

**形状（唯一一张表）**：`ErrorEvent`（`fp, source, component, scope, severity, firstAt, lastAt, count, message,
 detail, ref`）。类型住 `src/web/view/error-types.ts`（零 import），计算住 `src/server/api/error-{fingerprint,scan,
registry}.ts`：

| 腿 | 来源 | 闸（巡检是后台热路径，三腿都要过） |
|---|---|---|
| A 本机组件 | 组件日志尾 `LOG_ERR_RE` 判色 | 每 `课程\|组件` 日志文件 `size:mtime` 签名：未变 ⇒ 零读盘且**复用上一拍事件**（丢弃会把「日志没动但有错」读成「错误消失了」） |
| B hub job | `<课>/remote-jobs/<jid>/fail.json` 的 `detail` | 已见 jid 集合（`fail.json` 首写胜出 ⇒ 每个 jid 只读一次） |
| C 云机上报 | hub `GET /admin/errors?since=` | 只在自己的 **10s 独立节拍**上探（`snapshot-refresher`），`/api/state` 路径零探测 |
| D 节点 | 池视图行的 `lastError` | 读既有 SWR 缓存（不重复扫、不新增探测） |

**三条定死的判据**（都是「不定死就会以看似合理的写法做错」那类）：

1. **`fp` 不含 `scope`**：指纹 = `shortHash(source | component | normalize(message))`，`normalize` 去 hex / 数字序列 /
   时刻 / `tmp/` 之前的绝对路径前缀。不归一 ⇒ 「`it=17` 失败」与「`it=18` 失败」是两条，一次连续失败刷出几十行；
   把课名算进指纹 ⇒ 同一条错在 10 门课上变 10 条（`scope` 改取**最近一次命中**的那个课名）。
2. **两个时刻必须分开**：账本 `firstSeenAt`（**不可变**，只做「见过」的种子，决定要不要 append）vs 内存 episode
   `firstAt`（**可重置**：某拍没扫到 ⇒ episode 结束，重现时置为当时时刻，是 **ack 身份**）。混用会让账本里的已知 fp
   复发时既不 append 又不改 `firstAt` ⇒ **一次「知道了」永久静音**。`count` 也在这层定规：腿 A 每拍读到的是窗口内
   **绝对读数**，所以 episode 内取 `max`（单调不减），**不跨拍累加**（累加会在文件没变时虚涨）。
3. **腿 A 的 `detail` 是整块**：命中行 + 向上到上一个带 `[HH:MM:SS]` 前缀的行为止（那行才是 `LOG_ERR_RE` 唯一命中的
   一行，`Traceback` 头与 `File ...` 行都在它之上）。只搬那一行 = 「只有翻日志才知道原因」原样保留。上限 4000 字符
   （与 `hub/http_face.py::_clip` 同量），超限取块首 20 行 + `…（已截断）`。

**首页入口与详情页**：首页 = 告警坞**第 9 类汇总条目**（0 或 1 条：逐条清单是详情页的事）；为此 `AlertAction.kind`
闭集放宽出唯一一个**无副作用**的 `'link'`（渲染成真 `<a href>`、**不挂 `onClick`**，可中键/右键新开标签）。
详情页 `/errors` 是**第 3 个独立页 / 第 4 份 bundle**（照 `/log` 范式：服务端整页服务 + 不参与主 bundle 路由 +
只读面照渲 —— 只读的边界是**动作**，不是读面）。2026-10-19 起它**包进主页外壳**（`Shell` + `NavSidebar` +
`Topbar`，导航/主题与其它页一致），但**仍是独立 bundle**（父 plan N5/Q2 不反转；见 DECISIONS
§2026-10-19-goalnn-error-page-shell-and-resolve）。`detail` **不进** `/api/state`（3s）与 `/api/errors`（4s）的投影，
展开某一行时才 `GET /api/errors?fp=` 懒取（一页几十条 × 4000 字符不该每 4s 全量搬一遍）。

**去噪、分类与活动度**（2026-10-19）：

- **访问日志按状态码判级别**（`parseLogLine`）：行首 `"METHOD path HTTP/x.y"` + 状态码，`<500` ⇒ info、`>=500` ⇒ error；
  不再因为路径含 `errors`/`worker-error` 就把 200 当错误。识别不依赖行尾状态码（尾窗会截断长 query）。
- **traceback 续行不单独成事件**：`During handling…` / `The above exception…` / `File "…"` / `Traceback (…)` 只在
  命中行的 `detail` 块里出现；不按「缩进行」一刀切。
- **`classification`**（`transient-network` / `process-lifecycle` / `dependency` / `capacity` / `remote-failure` /
  `multi-process` / `unknown`）由服务端规则表判定；`/errors` 默认隐藏前两类，按分类分组，「显示噪声」可放行。
  分类**不替代** severity：`err/warn` 仍表示「多严重」，classification 表示「该不该现在打断你」。
- **`activity`**：源文件 mtime 静默 > 24h ⇒ `historical`（历史课/停机前的旧日志）。历史事件仍在 `/errors`
  （「显示历史」开关），但不进首页告警坞、不计未 ack —— 否则去开课闸后 185 门旧课的错误会全变「此刻活跃」。
- **采集与课程解耦**：全局组件（selfNode/hubServer/localWorker/cloudflared）**每拍只扫一次**（缓存键 = 组件|绝对路径）；
  `trainingLoop` 逐课扫；**无开课闸**。每文件最多 20 个不同 `fp`，缓存键不在本拍扫描集就淘汰 —— 这是 2026-10-17
  内存事故（185 课 × 全局日志重复缓存 = 400MB）的直接防线。
- **自动撤销**：瞬时两类连续 2 拍未再出现 ⇒ 移出活跃表、进内存 `resolved` 环（≤50 条/24h，`/api/errors.resolvedItems`），
  页面底部「最近已恢复」单列；非瞬时类保持「消失即结束」。
ack 分工写死：首页汇总条的「知道了」**只关它自己**，逐条 ack + 「全部标记已读」在详情页（两者键不同，所以前者不会替
后者静默结案）。

**账本**：`tmp/component-errors.jsonl`（append-only）。行有两种 `kind`：
`seen`（**新 `fp` 首次出现**时一行，带 `classification`/`activity`）与 `resolved`（瞬时错误自动撤销时一行，
带 `resolvedAt`；同一 `fp` 最多一条）。`replayErrorLedger` 只把 `seen` 行当「见过」的种子，跳过 `resolved` 行
⇒ 重启后重现的错误仍按新 episode 处理。账本仍不是出现次数表，可 grep、有界。
路径走 `core/paths.ts::errorLedgerPath()`（`BCITY_ERROR_LEDGER` 可重定向）——与 `tmpLogsDir()` / `consoleLogPath()` /
`loopControlPath()` 同规：**否则跑测试会把指纹写进操作员真账本**（2026-10-16 实测：不设这一条，用例第一次跑就落到真盘上）。

**门禁与坑**：

- `link` 动作是「真链接」不是「按钮」：SSR 断言钉形状（`href="/errors">查看详情</a>` 且不出现 `>查看详情</button>`）。
  原因：`preact-render-to-string` 丢掉全部事件处理器，冒烟拦不住「点 link 误触 `onAct`」；能拦的是「它根本不是按钮」。
- **`node:` 对象键的第二次事故**（第一次见 §1443 那条）：`errors-app.tsx` 里 `{ node: '节点' }` 让 `errors.js` 构建期红
  （禁词闸 `FORBIDDEN /node:/`）。**给键加引号没用** —— 转译器会把合法的标识符键去引号，产物仍是 `node: "节点"`；
  改成 `new Map([['node', '节点'], …])` 收场。任何「来源/角色 → 中文」的映射表都别再写对象字面量。
- `/errors` 的侧栏项让 `tests/web-view-routes.test.ts` 的 link href 白名单（原先硬编码 `startsWith('/eval') ||
  startsWith('/log/')`）变红 —— 那条断言不是在守契约，只是在数「有几个独立页」⇒ 改成**数据驱动**：href 必须落在一个
  「不在 route 面的 `PAGES` 键」的规范路径上。新增独立页从此只改 `routes.ts` 一处。
- 夹具纪律（沿用 `/api/state` 那条 F11 口径）：`web-ssr-readonly.test.ts` 的只读夹具必须把 `errors: null` 也造成事实
  —— `errors` 读的是**活状态**，本机任一组件一出错，坞里就多一条 err，那条只读用例会跟着红/绿。

**P 批次已落地**（2026-10-16，与本条同窗口）：云机侧两条腿 —— E3 用既有 410 通道把 `traceback` 带回家
（`worker_server.set_error(detail=)` → 410 体 `fail_detail` → `push_dispatch.push_failure_record`）；E4/E5 走
`POST /admin/worker-error`（hub 侧 TTL ring，控制台腿 C 读 `GET /admin/errors?since=`）。⚠ 改 `nn-training/**`
⇒ 翻训练 code zip、云机 worker 下次校验 `CodeChangedError` 自愈重启一次（plan §7-Rk1）；**真机端到端未验**
（要一段真云机跑满）。技术正文 `docs/nn/remote-transport.md` §103。决策：
`DECISIONS.md` §2026-10-16-goalnn-component-error-registry。

## §38 收官原因进横幅：`run_complete.cause/detail` +「说人话 + 指引按原因分叉」（plan/run-complete-cause-banner，2026-10-15）

**三次现场**（同一天，`tmp/y5-term`）：① 17:13 因 `max_hours: 12` 到顶收官 —— 真原因只写在**上一行**
`gate_verdict`（`STOP`，`max_hours 12.0h 到顶（轮级硬断）`），横幅只有模板文案「正常收官（it238/500）」，
而固定指引还劝「改大 iters」（用户照做，白挨一轮）；② 17:21 又收官一次，**账本/日志里没有任何判决**
—— 真因是「收官后重开」热复用 runner、陈旧 `finished=True` 让 `LoopRunner.planner` 第一行
`return []`（决策 `DECISIONS.md` §2026-10-15-goalnn-serve-revive-clears-runner-finished）；
③ 当时唯一的出路是**重启 trainer**（用户原话：「重启 trainer/hub 后，再重启课程就好了」）。

**用户口径**：横幅/悬停/矩阵必须**标明具体原因**（说人话），且**续跑指引与原因匹配**。

**落地（两侧 + 文案）**：

* **写侧（唯一真相）**：`run_complete` 新增两个**可选**键 —— `cause`（ASCII 枚举：`iters` / `max_hours` /
  `course_gate` / `breaker` / `stop_loss` / `kickstart_burn` / `paired_kill` / `leg_abort` / `unknown`，
  与 `gate_verdict` 同口径）+ `detail`（人话短句，带数字）。**唯一写点** = 各停车判据自身
  （`loop_guards_trip`（熔断/止损）· `loop_guards_leg`（干烧/配对杀臂）· `loop_guards_gate`（I2 停腿/
  预算硬断）· `_leg_abort` 的唯一读点 `loop_round_steps`）；**唯一读点** = `loop_lifecycle.finish_course`
  （读一次即清；空 ⇒ 跑满记 `iters`、无限课程记 `unknown` —— **绝不编原因**）。`reason` 尾部追加
  `：<detail>`，**旧词头与旧尾串逐字不变**（手工 grep 与老读面不受影响）。
* **读侧**：`server/api/loop-complete.ts` 透传 `cause/detail`；**老账本**（无这两个键）退一步看**恰好
  上一行**的 `gate_verdict(STOP)` ⇒ 归到 `max_hours`，并把内部术语原文**改写成说人话**
  （`12.0h 到顶（轮级硬断）` → `墙钟 12h 预算到顶（预算从课程首启累计，重启不续命）`）。
  两行都没有 ⇒ 不带 cause，文案逐字回落原文（宁缺不编；只认上一行、只认 STOP，不扫历史）。
* **文案单源**：`web/view/course-status.ts::describeRunComplete()` —— pill/矩阵与告警坞共用同一句；
  **指引按原因分叉**（只有 `iters` 才说「改大 iters」；`max_hours` 说「改 max_hours 且预算跨重启累计」；
  熔断/止损/干烧/配对杀臂说「先看对应读数，别只调 iters」；`leg_abort` 说「查远端日志与 token/隧道」）。
  屏上不得出现内部词（`gate_verdict`/`decider`/`ROUND_STOP`/「轮级硬断」）。

**门禁（本次全绿）**：`dashboard`: `bun run typecheck` + `bun run test`（**1593 pass**）+ 三份 bundle 重建
（`bun dashboard/src/server/build.ts`：app/log/eval ok）· 根项目 `bun run check`（**2561 pass** / 3 skip）·
nn 侧受影响全量（`tests/worker` + `tests/trainer` + dag/reuse/layering/LOC/production-isolation）
**1914 pass** + `ruff check .` + `mypy .`（682 files）。用例新增：`server-api-loop-complete.test.ts`
四格（新账本透传 / 枚举外的 cause 当没有 / 老账本上一行兜底并改写 / ABORT·非判决·空 ⇒ 不带）·
`training-pills.test.ts` + `web-course-status.test.ts`（`max_hours` 不许再劝「改大 iters」，且 `itX/Y` 仍在）·
`test_loop_park.py`（三格 cause 组装：判据写了原因 / 跑满 / 无限课程 `unknown` + 可选键 schema）。

**未结**：`cause` 是新键 ⇒ **老账本只能靠上一行兜底**，且只覆盖 `max_hours` 一种（当时唯一会带原因的
判决）；段末（半离线 J2 未落地）那条轴不在 `run_complete` 里（见 `docs/nn.progress.md` §32）。

## §37 节点贡献统计的 PPO 组收下自主腿：`offline_artifact` + 两个身份字段（plan/offline-leg-ppo-attribution，2026-10-12）

**触发**（用户 2026-10-12 报障）：「kaggle 自主 worker 今天完成了 600 轮 ppo 任务，却不显示在
 dashboard 页面的节点贡献统计数据里。」

**为什么之前不显示**（三处断链，缺一不可）：

| # | 断在哪 | 事实 |
|---|---|---|
| **A** | hub 落 `offline_artifact` 账本行时**不写身份** | `hub/store_offline.py` 的两处落点（`<run>/metrics.jsonl` 与课程账本）都没有 worker 字段 |
| **B** | 自主腿与队列腿是**两套命名** | 自主腿：`{HOSTNAME}-{uuid8}`（`.worker-id`，**进程身份**）；队列腿：`<env>-<link>`（`worker_tag()`，**可读名**）。hub 侧只有前者 ⇒ 变不出可读名 |
| **C** | dashboard 的 PPO 读面**只认 `job_*`** | `readPpoAttribution` 的 `if (typeof jid !== 'string') continue` 把没有 `job_id` 的行整行丢掉（offline 行根本没有 job_id） |

**决定**（口径先定死）：

| 项 | 口径 |
|---|---|
| **两个身份字段，永不合并** | `worker` = claim 身份（客户端自报优先，否则**本课 hold 镜像**兜底；**不判活性**——只回答「这轮是谁推的」）· `worker_name` = **可读名**（只有客户端自报这一条来源） |
| **可读名 = `kaggle-o`** | `worker_tag(offline=True, hub_url=…)` = `<env>-o`（本机 `local`）——**用户裁决 2026-10-12**：自主腿走的**就是**离线链路。`kaggle-c` 是同一台盘队列腿的名字 ⇒ 面板上两行是**故意**的（链路不同，不并） |
| **单位口径** | **1 条 `offline_artifact` = 1 个 job 等价单位**（队列腿 1 job = 1 轮 it）；与采样侧 `readOfflineLegs` 的剔除是一加一减，**不是**重复计数 |
| **缺身份** | 两键皆缺 ⇒ 键**整个缺席**（不写空串/null） ⇒ 渲染 `(未登记)`（既有口径，**不发明新占位符**） |
| **历史** | 用户裁决**不修**：602 行（两课各 301 条）原样留在 `(未登记)`，不从 hub 日志回填、不回溯改写 |

**落点**：`hub/store_offline.py::_artifact_identity`（新键排在 `**(row if isinstance(row, dict) else {})`
展开**之后** = 客户端给的字节不许冒名） · `remote/plan_handoff.py::open_run_context`（算名字——
`worker_tag` 是 L3，而 `offline_deliver`(L1)/`deliver_proc`(L2) 在它下面，自己算就是向上依赖） ·
`remote/deliver_proc.py`（工厂 + 进程代理 + **`process` 模式那条子进程一跳**：`NN_WORKER_NAME` env） ·
`remote/deliver_worker.py`（真发体的那个进程读 env） · `remote/offline_deliver.py`（body） ·
`dashboard/src/server/contribution.ts`（`readPpoAttribution` + `offlineIdentity`）。

**测试**：`tests/hub/test_offline_backfeed.py`（两处落点 / 自报优先 / hold 兜底 / 无 hold 缺席 /
`row` 不许冒名 / 类型噪声）· `tests/remote/test_offline_deliver{,async,proc}.py`（体 · 拉起面的 env ·
**真子进程端到端**）· `tests/test_remote_dag.py`（新边 `plan_handoff`→`job_lifecycle` 仍严格向下）·
`dashboard/tests/worker-contribution.test.ts`。

**指针**：DECISIONS `§2026-10-12-goalnn-offline-leg-ppo-attribution` · plan `plan/offline-leg-ppo-attribution.plan.md` ·
上游口径 `§2026-10-06-goalnn-offline-leg-sampling-exclusion`（本条补的正是它欠的前半句）·
本节提到的面板两组/角色隔离语义见 §23。

## §36 self 节点低盘告警：预警档（4096）与拒收地板（2048）是两件事（plan/self-node-disk-alert，2026-10-09）

**触发**：2026-10-08 self 节点 1h41m（08:13–09:55）不参与 rollout/eval，全程控制台**零告警**——
`diskFreeMB` 早就在 `/v1/status` 里（`pool.ts` 取回、塞进 `SelfStatus`），但 `dashboard/src/web`
一个字都没渲染；告警坞 7 个条目函数无一与磁盘有关。故障在操作员的视野里完全不存在。

**口径（两张表不能合并）**

| 名字 | 值 | 语义 | 谁执行 |
|---|---|---|---|
| 拒收地板 `DISK_FLOOR_MB` | **2048（冻结）** | 低于它 agent 对全部作业回 503 | agent（强制） |
| 预警档 `DISK_WARN_MB` | 4096 | 低于它只是**告诉操作员**，照常收活 | 纯观测（告警坞） |

抬地板的备选被**轨迹否决**：实测训练中盘长期停在 1.2–1.8GB（Oct8 08:13→09:44）⇒ 抬线 = 永久拒收。

**读面契约**

- agent `/v1/ping` 与 `/v1/status` **同源同拍**报五字段：`diskFreeMB / diskLevel(ok|warn|critical) /
  diskWarnMB / diskFloorMB / diskLevelSince`（进档时刻）。阈值由 agent 报——**看板永不硬编码 MB**。
- 档位带回差 512（入档严格 `<`、出档 `>= 阈值+512`）⇒ 不抖振；**回差带 [2048,2560) 里 agent 照常收活**
  ⇒ 「已在拒收作业」只能由 `freeMB < floorMB` 判，**不得由档位推**。
- 告警坞新一类条目：`warn`→warn / `critical`→err；**ack 事件身份 = 档位 × 进档时刻**
  （`self-disk\|self\|<level>@<since>`）——档位内不打断、换档/复发必重弹；条目排在坞最前
  （同严重度按输入顺序稳定，最会变糟的那条不被折叠）。动作只有「知道了」（磁盘要人去清）。
- **降级**：`selfDisk = null`（旧 agent / self 行未探到 / 不可知）⇒ **不出条目**；NodeStats 徽标同款
  ——没有档位就只显 MB，**绝不编一个档位**（不可知 ≠ ok）。
- 取数面 = 机群级 `FleetProbes.nodes` 的 self 行（`state-view` **只读缓存值**，不裸调 4s 超时的
  `/v1/status`）；徽标走 `/api/pool.selfStatus`（同一份 agent 事实的另一条读面）。

**测试/证据**：见 DECISIONS §2026-10-09-goalnn-self-node-disk-alert；全文 → `plan/self-node-disk-alert.plan.md`。

## §35 控制台 v2 词表与钮：接管（hold）是唯一真源（plan/worker-type-dispatch-model，2026-10-08）

**触发**：M4（`beee107f`）把「课程模式」整条从控制台拆掉——意图表、回灌、三颗钮、权威徽标全删。
本节是 v2 的**读面契约**：控制台显示什么、哪颗钮能改什么、四个词各自是什么意思。

### 33.1 读面

- `overview.holds`（`hub/admin.py` 的 `holds` + 同拍的 `holdFacts(queue.hold)`）= 接管唯一真源：
  `{worker_id, state(live/stale), last_progress_at, progress_ago, expires_in, iter, iterSource}`。
  · `iter` **只认云机回传**（`offlineLastIter`）；拿不到就是**未知**（`iterSource=null`，**不**拿本地队列
    指针或账本指针充数——「本机下一轮指针」在接管期不适用）。
  · `state` 与派发闸同源：`live` 才压下协作派发（`ppoQueueStall` 判据 = `state === 'live'`）。
- `overview.pendingExports`：导包软态（`{by, at}`），超窗（900s）即**惰性过期**——「说了要导包、
  多久没动静」就是 `offline_stalled` 的 `pending-export` 锚点。
- `offlineDisks`：报到面（谁在跑自主腿）。worker 行按类型画徽标：持 hold ⇒ **自主**；
  否则按最近一次露面面（`offline_disk` 报名 ∪ peek/claim 登记）；null **不画**（宁缺勿猜）。

### 33.2 词表（课程状态 pill）

| 词 | 含义 | 判据 |
|---|---|---|
| `autonomous-running` | 云机执行中 | hold `state=live` |
| `autonomous-waiting` | 等云机接管 | 开课 ∧ 无 live hold ∧ 本机在 held 等待（`held-wait`） |
| `autonomous-stale` | 接管掉线·已恢复协作 | hold 存在但 `state=stale`（15 分钟无进度自动恢复说明写进告警文案） |
| `held-wait` | loop 侧 held 等待 | trainer 的 `WAIT_HELD`（与 `autonomous-*` 同席读） |

### 33.3 钮（只剩这些）

- **强制解除接管**（`release_hold=1` → `hubReleaseCourseHold`）：`409 ⇒ ok:true`「本来就没接管」
  （目标态已达，不报错）。它是**唯一人工解除出口**。
- **导出任务包**（保留）：`autoOfflineHandoff` **只导包**（不再「停本机」——「停本机」随
  `course-mode.ts` 整模块退役；导包成功后由云机 claim 自动建立接管）。
- **停课**：不再推 hub（唯一 opt-out 就在「开课标记」本身）。
- `rolloutSrc`（auto/local/node）仍在**开课弹窗**里：它是**执行位置**不是在线/离线；
  `'run'` 退役（容忍读 ⇒ 映射 `local` + 一行 WARN，不 brick 课程）。

### 33.4 删除面（旧版对照）

`course-mode.ts`（542 行）· `TrainMode` 类型 · `console-state.courseModes` · 启动回灌 ·
开课弹窗 `trainMode`（`body.trainMode !== undefined` ⇒ **响亮 400** 退役文案）· 权威徽标/modeDrift ·
切离线/切换成在线/交还自动三颗钮 · `intent-drift` · `state-view` 顶层 `offline` 键。
`loop-control.json` 的 `held` 条目由控制台按**同一次读**写缓存（校验课名 / 去重 / 原子写 /
只替补 `held` / 空数组也写 / 永不抛）；它是 hub 事实的**缓存**，不是第二事实源
（三前提：版本+回执形状 / 旧 trainer 宽容 / 同机时钟）。

---
## §34 空置内存锯齿的真凶：`logTail` 读整文件，而 `componentViews` 每 5s 对每个组件调它（plan/dashboard-pool-history-idle-cost §7，2026-10-07）

**触发**：§33 把池历史排除（`aggMemo` 命中 ⇒ 空置零重算）后，856MB 峰值**仍未定位**。这次**先测后改**：
临时探头（`dashboard/tmp/probe-idle-cost.ts`，只读）逐路径测「耗时 + **未 GC 的 heapΔ** + rssΔ」——
heapΔ 就是「分配速率」的代理。

**改前实测**（`x21-psh-k10`；本机 `tmp/` 180 个 >512KB 的日志/账本，合计 1038.9MB，最大
`trainer-cluster.log` 142.9MB）：

| 路径 | 耗时 | heapΔ | rssΔ |
|---|---|---|---|
| `componentViews(course)` | 2348ms | **94.9MB** | 260.9MB |
| `getSlowSnapshot(course)` | 751ms | **113.4MB** | 303.9MB |
| `buildStateView()` | 2087ms | **138.7MB** | 216.7MB |
| `computeFleetProbes(cfg)` | 1333ms | 18.0MB | 39.6MB |

**根因**：`views.ts:111` 的 `componentViews` 对 **ALL_COMPONENTS 每一个组件**调 `logTail(logRel)`，
而 `logTail` 的实现是 `readFileSync(整个文件)` + `splitLogBytes`（**逐行 `new TextDecoder`**），最后
只取尾 5 行。本机 `sampler-agent.log`（selfNode）**22.5MB** + `hub-server.log`（hubServer）**56.2MB**
⇒ **单次 `componentViews` 读 ~80MB 磁盘、分配 ~95MB 堆 + ~100MB external**（`readFileSync` 的 Buffer）。
而 `startSnapshotRefresher` 每 **5s**（`SNAPSHOT_REFRESH_MS`）跑一次 `getSlowSnapshot(operatorCourse)`，
`/api/state` 每请求再拍一次 ⇒ **锯齿就是这么来的**（峰谷都贴着 5s 拍）。
次要同款：`readLogTail` 的 `totalLines` 分支对 `fileSize ≤ 8MiB` 的文件 `readFileSync` **整个文件**，
只为数行数（调用点里有一批是每拍的：`snapshot-cache.ts:199` 每 5s 读账本）。

**修法（两条，都是「有界读」）**：
- `logTail` 改**尾部窗口读**（`LOG_TAIL_BYTES = 256KB`，与 `readLogTail` 同法；文件 ≤ 窗口时
  `window = fileSize` ⇒ 与旧实现**逐字相同**）；行仍按 200 字符截断（无省略号，原语义不动）。
- `readLogTail.totalLines` 改**分块计数**（`countLines`，内存恒定 1MiB；与旧全文件版逐字节等价）。

**改后（同一测量）**：`componentViews` **1232ms / heapΔ 0.1MB / rssΔ 6.3MB** ·
`getSlowSnapshot` **25ms / 0.0MB / 6.1MB** · `buildStateView` **1503ms / 2.8MB / 18.3MB** ·
`logTail(22.5MB 文件)` **3ms / 0.0MB**。**heapΔ 降两个数量级**（94.9→0.1MB；113.4→0.0MB）。

**残留的是网络、不是内存**：`componentViews` 仍 1.2s、`buildStateView` 仍 1.5s —— 那是 ping / hub
探测的超时预算（1.5–2.5s）；`computeFleetProbes` 1.3s / 6.8MB 同理。内存面已干净。

**落点**：`dashboard/src/server/api/logs.ts`（`logTail` + `countLines`）·
`dashboard/tests/server-api-logs.test.ts`（等价性 ×2 · 大文件尾窗 · 性能护栏 · `totalLines` 分块）。

---
## §33 池历史大流的重建判据：文件大只决定「怎么读」，不决定「要不要重读」（plan/dashboard-pool-history-idle-cost，2026-10-07）

**触发**（用户）：没开训练时 `bun src/server/server.ts` 空置，内存 WS 在 280–856MB 锯齿。原 plan 的根因
是「45 个大流每 5s/15s 各被重读一遍尾部 ≈ 每拍 5 万次 `JSON.parse`」。

**评审更正（同日，先测量后动手）**：这条根因**不成立**。聚合入口 `aggregateNodeHistory` 早有 `aggMemo`，
判据 `aggMemoReusable` = 「**指纹相同 ⇒ 复用，与时间无关**」（`pool-history.ts:128`），指纹 = 全部 meta 的
`dir|mtimeMs|size` + 腿指纹（`:1417`）。空置无写入 ⇒ 指纹不变 ⇒ **命中 ⇒ 连流循环都不进**。旁证：
`scanPoolStreams` 是 30s 时间窗但 `restat` 保序 ⇒ 指纹不抖；既有绿用例 G2「指纹未变 ⇒ 第二次调用零读盘」
就是这条契约。原 plan 的 ★ 红用例（两拍不动、断言 `fullRescans === 0`）因此**测的是 memo，不是它想修的东西**
（新旧代码上都绿）。盘面事实也与原 plan 不符：池根是**仓库根 `tmp/`**（不是 `nn-training/tmp/`），
**199 个 meta / 126.8MB，其中 13 个 >2MiB、5 个 >8MiB**。

**真代价（本次修的）**：旧判据 `st.size === 0 || src.size > LARGE_META_BYTES || rewritten` 把「文件大」和
「要不要重建」绑死 ⇒ **只要本循环被进入**（首见 / 任意流变动 / 腿指纹变化），所有 >2MiB 的流**无论自己变没变**
都重读一遍尾部 —— 即「一个流追加一行 ⇒ 连坐 12 个大流重扫」。修法：拆出 `grewOrChanged`（size 或 mtime 变了），
大流条件改为 `src.size > LARGE_META_BYTES && grewOrChanged`（该分支保留 ⇒ truncated 读法与口径一字不动）。

**同批修的另两条**：
- `readChunkLines` 增量游标：旧实现每切一行 `tail = tail.slice(idx + 1)` 重建整个尾串 ⇒ 单块拷贝量
  ≈ 块大小 × 行数 / 2（1MiB / ~4200 行 ≈ 2GB 临时字符串）。改 `start` 游标 + **块末归位一次** ⇒ O(文件大小)；
  8MiB 安全阀因此天然判在「残片」上（归位后 `tail` 就是残片）。实测 ~8MiB / 30 万行 219ms。
- `/api/poolCounters`：把 `poolHistoryCounters()` 暴露成只读端点 —— 空置隔段取两次，`computes` /
  `fullRescans` / `bytesRead` 不得增长。**纯读**（浅拷贝，不触发聚合），测试钉死零副作用。

**被否决**：① 空置降频（原 P1-1）—— 要新造一份「有没有课在训」的判据，与 `loop-queue.ts:204`「别再往外要
第二个 `training: string[]`」冲突，且前提已被证伪 ⇒ 不做。② 调高 `LARGE_META_BYTES`（原 P1-2）——
**方向反了**：阈值越大，走全量分块读的流越多，而 truncated 分支是**尾部 512KB 有界读**、更便宜 ⇒ 保持 2MiB。

**未决（本 plan 范围外）**：856MB 峰值真凶**仍未定位**。候选：`readLogTail` 对 `fileSize ≤ 8MiB` 的文件会
`readFileSync` **读整个文件**算 `totalLines`（`api/logs.ts:190-206`；每拍调用点 `snapshot-cache.ts:199` /
`state-view.ts:43` / `ledger.ts:161` / `overview.ts:281` / `exit-watchdog.ts:444`）· `getHubAdmin` /
`getFleetProbes` 的网络超时 buffer · `getLoopQueueView` 每 10s 起一个只读 python（`server.ts:291-295`）·
`buildStateView` 的对象图。下一步：空置取 `/api/poolCounters` 两次，`computes` 不涨即确认 R1 证伪，再逐条测。

**落点**：`dashboard/src/server/pool-history.ts`（判据 + 游标）· `dashboard/src/server/api/pool.ts` + `server.ts`
（端点）· `dashboard/tests/server-pool-history.test.ts`（P0-1 三例 / P0-2 四例）· `dashboard/tests/server-api-pool.test.ts`。

---
## §32 回放导出选择器：按评估轮选，而不是按「浏览器此时拿到的滤出视图」选（plan/replay-export-eval-round-picker，2026-10-06）

**触发**（用户）：首页「导出 replay」只能导出**最新**权重的 replay，要改成支持用**任意 eval 轮**的权重导出。

**关键发现**：后端早就收 `iter` + `wver`（`api/route.ts` 的 `POST evalReplays` → `worker/eval_replays_once.py
--iter N --wver <16hex>`，按 wver 在四类候选里找权重）。卡点只在**前端**——弹窗的数据源是「此刻滤出视图」，
与「哪一轮」不是一回事。

**换轮架构（三句话）**：

1. **选择器数据源 = 轮级账本**（`eval_log.jsonl` 的 `eval_summary` 行），不是浏览器侧的过滤快照。
2. **受理 = 落 manifest**：`POST evalReplays` 受理即 `rmSync` 旧 manifest ⇒ 此后「盘上有 manifest」
   只可能是**本次**导出写的。
3. **归因判据只看 `manifest.iter === 所选轮`**（`jobOutcome()`）：不等 ⇒ 当上一次产物，不自动交付。

### 32.1 落点

| 面 | 落点 | 说明 |
|---|---|---|
| 数据 | `iters.ts::readEvalGames(trajDir, iter?)` | 由 `readLatestEvalGames` 泛化：`iter` 缺省 = 最大 iter（今天的行为逐字不变）；**给了但该轮无 summary ⇒ null（绝不回落**——回落 = 拿别的轮的读数冒充） |
| 数据 | `iters.ts::readEvalRoundOptions(trajDir)`（新） | **summary-only 单趟扫描**：逐局行占体积 99%，本函数一列不读（成本纪律先例：`eval-board/ckpts.ts` 只 stat / `stack/kickstart-receipt.ts` 不调 `readEvalSummaries`）；按 iter 降序；谓词 `Number.isInteger(iter) && iter>=0 && wver` 与 `readEvalGames` **同源**（否则漏出「列表里有、点开零行」的形状）；`reusedWver` 标出「回填读数」（本轮的逐局行归属原 iter，选开是空表） |
| API | `api/eval-games.ts::parseEvalIterParam`（新） | 缺省/空串 ⇒ `undefined`（最新轮）；**非整数 ⇒ `null` ⇒ 400**（「非法」与「没选」是两件事，不静默当缺省） |
| API | `api/eval-games.ts::buildEvalRoundsView`（新）+ `server.ts` `GET /api/evalRounds` | 轮列表（`{course, rounds[]}`）；无 eval_log ⇒ 空列表 |
| API | `api/eval-games.ts::readReplayManifest` | 转出（export = 单测可直调）+ **白名单式重建显式透传 `failReason`**（不 spread raw：新字段不在这里透传，视图永远看不到它） |
| API | `api/eval-games.ts::evalReplayFileResponse` | 下载白名单加 `manifest.ok` 一档：失败 manifest 的文件**不可下载** |
| 受理 | `api/route.ts` `POST evalReplays` | 受理即 `rmSync(manifest, {force:true})`——**归因不变量**：不删的话，上次成功导出恰好同轮 + 本次硬杀（SIGKILL/OOM，走不到 python 的 fail-manifest 写入点）⇒ 弹窗按 iter 判据把旧产物当本次结果（假「导出完成」+ 重复交付）。`rmSync` 抛 ⇒ 整次 POST 500，**不吞** |
| 视图 | `metric-types.ts` | `EvalRoundOption` / `EvalRoundsView` / `EvalReplayManifest.failReason?` |
| 客户端 | `api-client.ts` | `fetchEvalGames(course, iter?)` / `fetchEvalRounds(course)`；**POST 不新增 helper**——仍走既有 `postAction('evalReplays', …)` |
| 弹窗 | `ReplayExportModal.tsx` | 头部 `<select className="tc-sel" aria-label="选择评估轮">`（**不是 segmented**：既有组件路由）；打开先拉 `evalRounds` ⇒ `selectedIter = rounds[0].iter`（降序首项 = 最新）⇒ 再按它拉 `evalGames`；切轮复位勾选/状态/phase/目录句柄；**导出中禁用选择器**（busy 是全局单键，切轮只会吃 409） |
| 文案 | `Hero.tsx` | 「导出 replay」→「从任意评估轮导出回放」+ title 改写 |

### 32.2 失败留痕（python 侧）

`worker/eval_replays_once.py` 抽出 `write_fail_manifest(manifest_path, *, course, it, wver, reason, requested=0)`：
与成功 manifest **同 schema**（控制台是白名单式重建，缺键 = 等于没写）。三处提前 return 前调用
（games 不可读 rc=2 / games 列表为空 rc=2 / 权重未找到 rc=3），`main()` 抽出 `_export()` 后再加**兜底 except**
（未捕获异常 ⇒ `failReason = "crash: <类型>: <消息>"`，rc=4）。写盘失败只告警（best-effort）——返回码语义不动。

### 32.3 用例与门槛

* `dashboard/tests/console-eval-games.test.ts`（改写）：`readEvalGames(trajDir, iter)` 指定轮 / 缺省最新 /
  **该轮不存在 ⇒ null（不回落）** / 同 iter 两套 wver 不混 / 坏行与 `source` 行排除。* `dashboard/tests/console-eval-rounds-api.test.ts`（新，8 例）：`parseEvalIterParam` 三态（缺省/空串 ⇒
  undefined；整数 ⇒ 数字；`2.5`/`abc` ⇒ null ⇒ 400）/ 轮列表降序 + it0 在场 / `reusedWver` 标注 /
  回填轮打开是一张空表（`view.games = 0`，不拿 summary 的 200 冒充）/ 不存在的轮 ⇒ `available:false`
  **不回落** / **结构守卫**：`rmSync` 旧 manifest 必须落在 `busy.add` 之后、`spawn` 之前（F4 的
  「受理即作废」不变量——行为档做不到，真正的验收是真机导出中强杀 python）。
* `dashboard/tests/console-replay-manifest.test.ts`（新，4 例）：`readReplayManifest` 逐字段透传 /
  `failReason` 透传与缺失/非字符串/空串降级（不把噪声渲染成原因）/ 缺 `ok` 与坏 JSON ⇒ null。
* `dashboard/tests/web-app-replay-modal.test.ts`（新）：`roundLabel` 文案（it0 = 基线、缺失显式占位）/
  选择器禁用判据 / 「该轮无评估记录」与「暂无评估记录」分开 / `jobOutcome` 四档（no-manifest / other-round /
  done / 同轮失败上屏 failReason）。
* `nn-training/tests/worker/test_eval_replays_once.py`（新增 7 例）：失败 manifest schema 与成功同形 /
  父目录自建 / 写盘失败不抛 / `failReason` + data 字段清空 / 换写已有 ok manifest / **接线闸**：
  真跑 `main()` 验 rc=2 与 rc=4 都会把失败 manifest 写盘（删掉调用即红，已实测）。

**门槛（2026-10-06）**：dashboard `typecheck` 绿 + **1452 pass / 0 fail**（本次动过的 4 个文件共 34 例：
`console-eval-games` 13 / `console-eval-rounds-api` 8 / `console-replay-manifest` 4 / `web-app-replay-modal` 9）·
`bun dashboard/src/server/build.ts` 三份 bundle ok（app 390986B / log 60844B / eval 82065B）·
`nn-training/tests/worker/test_eval_replays_once.py` **15 pass** · 根 `bun run check` **2399 pass / 12 skip / 0 fail** ·
`bun run build` 过。

**指针**：计划 `plan/replay-export-eval-round-picker.plan.md` · 二轮评审
`plan/replay-export-eval-round-picker.review-bf.md` · 决策 `DECISIONS.md` §2026-10-06-goalnn-replay-export-eval-round-picker。

---

## §31 课程状态读面：单一派生 `courseStatus` + 意图表 v2 + last-known-good（plan/offline-online-status-switch，2026-10-05）

**触发**（用户 2026-10-04 报障「手动切成在线不稳定」的控制台侧）：同一门课的状态词此前由 pill
（`loop-queue.ts::coursePills`）与矩阵状态列（`course-matrix.ts::matrixStatus`）**各拼一份**——两条优先级表不同，
同屏两个 widget 可以互相矛盾（离线接管的课 pill「已收官」而矩阵「在训」）。根因是同一`{mode}`被拆读。

**意图表 v2 `{mode, pinned}`**（P1-8；`console-state.courseModes`）：

- 值升级为 `{mode: 'online'|'offline', pinned: bool}`；`pinned:true` = 那颗开关（人固定）、
  `pinned:false` = 开课弹窗/停课的**一次性选择**。**旧裸串读时归一为 `{mode, pinned:false}`**，写入一律 v2
  ——不把 F9 之前的存量噪声（每门开过的课都被写过 online）一次性 pin 上，否则整套自动交接被关掉；
  要固定请再点一次那颗开关。
- `setCourseMode`（那颗开关）= `pin=true` + `drop_jobs`；`unsetCourseMode`（交还自动）= 唯一解除口；
  `pushCourseMode` 的其它调用方（开课弹窗/停课）写 `pinned:false`。
- 回灌（`restoreCourseModes`）**带 pin**（R3-d）：`pinned:true` 条目按 pin 推送——不带的话 hub 对「被 claim
  翻过 offline」的课拒覆盖（400），意图与 hub 永久分叉且每次起 hub 都刷失败。`pinned:false` 保持 legacy 推送。
- **P1-5 文案**：切在线 =「已切在线并固定（pin）……**离线盘不再自动抢它**——要放回自动交接池请点「交还自动」」；
  交还 =「已交还自动：离线盘可再次接管」。两颗钮两个语义，不合并成一句话。

**单一派生 `courseStatus`**（P1-10，`web/view/course-status.ts`）：

- 一个纯函数把「这门课现在是什么状态」算成 `CourseStatus{kind, text, tone, title, source, stale, age, conflict}`；
  **pill 与矩阵读同一份**（渲染器只决定「词怎么说」，不决定「是什么」）。`NO_TAKER_LABEL`/`STUCK_LABEL`
  两个词也只在这里定义一次（告警坞同源 import）。
- 优先级：调度器行缺失 ⇒ `unknown`（读面不可用，**不是「空闲」**）→ 暂停/收官/中止 → 意图漂移 →
  hub 离线（回传维度，排在「进程没跑」之前——离线是 hub 的模式，与本地进程死活正交）→ 待进程 →
  hub 派发态（在飞/卡住/排队·无人取/预取中）→ 训练侧等待四态 + `offline-wait`（**离线 = 等待**，P1-3）。
  冲突档（`hub-unregistered`/`hub-no-process`）与主词正交，矩阵前置成警告词，pill 只写悬停。
- **authority 不在这里猜**（P0-2）：从 hub `/admin/queue` 每课行的 `authority` 读（hub `authority_of` 是
  唯一派生实现）；`null` = 旧 hub 没上报 ⇒「未知」。
- **未知 ≠ 否定**（R4-g）：hub 探针失败/训练侧空行都按「不知道」标注，不得渲染成「未在训 / hub 不认」——
  这是读面自己的缺陷，不是课程的事实。

**读面纪律（§3.10 / R4，P1-11）**：

- **last-known-good**：`server/api/overview.ts` 探测失败**不替换旧值**——失败在保值窗口（= 一个刷新周期
  TTL）内回上一拍完整探测 + `stale:{since, reason}` 标注；超窗退化成空探测（`url=null`，显示未知），
  **不无限保旧值**。`loop-queue.ts` 同规。`invalidateHubAdmin` 一并清 lkg 模块态（测试夹具隔离）。
- **滞回**（R4-b/d）：词只随**派生值变化**；来源可用性变化（读面失败/恢复）只改 `stale` 标注、不改词。
  风险上限 = 一个刷新周期且带 `stale.since` 标注。
- **矩阵 meta 的「显示缓存」文案与行为一致**（R4-e）。

**徽标与文案（P1-6 / P2-1）**：

- 矩阵行：**权威三态徽标**（`固定在线`/`固定离线`/`自动`；`stopped`/`not_offline` 是正交维不另造，
  `null` = 旧 hub 不猜不画）+ **租约徽标**（`可接管` = 静默超阈、新盘不必等 TTL；`已撤租` = 墓碑、
  新 claim 可直接覆盖）——两枚都带悬停全因。
- 告警坞（P2-1）：离线停滞条的 `detail` 在租约表可读时补两态——`stale-holder`「持有者已静默 Ns 超阈（可接管）……
  自动回收，下一拍自愈」；`revoked`「已撤租（墓碑）……新盘 claim 可直接覆盖，不需要人工清理」；
  租约表缺失（旧 hub）⇒ 不编租约事实。

**读数（2026-10-05）**：dashboard typecheck 绿 + **1400 pass / 0 fail** · 三份 bundle
（`bun dashboard/src/server/build.ts` app/log/eval）ok。用例：`tests/{web-course-status,state-read-freshness}.test.ts`（新）+
`web-course-matrix`/`web-app-coursematrix`/`web-alert-dock`/`course-mode`/`server-api-overview` 改写。

**指针**：决策 `DECISIONS.md` §2026-10-05-goalnn-offline-online-status-switch；hub/训练侧全文 →
`docs/nn/remote-transport.md` §67；计划 `plan/offline-online-status-switch.plan.md`。

## §30 课程配置不可开课：`blocked` 取值域 + pill 红 + 告警坞第 8 类（plan/course-startup-recover，2026-10-05）

**事故形状**：`x20-adv3-open-r2` 课程文件自相矛盾 ⇒ trainer 整课跳过，而控制台报「无外部等待，
下一步 precollect_join」——人对着不动的界面干等（事故全文与时间线 → plan §1/§6.3）。训练侧判据
（`openable` / `waiting.kind='blocked'` / 跳过课自动复活）→ `docs/nn/training-stack.md` §29。

### 30.1 取值域（契约面，三处必须同一次改）

`LoopWaitKind` 加 `'blocked'`（`loop-queue.ts`）——与 python `WAIT_BLOCKED`、
`tests/trainer/test_loop_plan_waiting.py` 逐字对应；漏一处 = 契约分叉（`run_rl_cluster.py` 文件头点名的纪律）。

| 面 | 落点 |
|---|---|
| 解析 | `parseLoopQueue` 加 `openable {ok, reason}`（**旧 python 缺字段 ⇒ ok=true**，宁可漏报不误报；`ok` 只认字面 `false`）· `WAIT_KINDS` 加 `'blocked'` |
| 上色 | `waitCls('blocked') → 'tc-mx__wait--blocked'`（红，`theme.css`）· `WAIT_TITLES.blocked` 文案 |
| pill | 起不来 = **红** `'起不来'`（优先级：暂停意图 > 收官 > 中止 > **配置不可开课** > 待进程 > hub 态 > 在等什么）——它不是「待进程」：进程起来也会被同一道校验拒启 |
| 告警坞 | 第 8 类 `courseStartupAlerts`（`alerts.ts`）：`err`；取数 = `stateView.loopQueue.rows`（app.tsx 一行接线，不新增服务端契约）；**按课过滤**（只看当前课，与停机横幅同族） |

### 30.2 告警文案与 ack 身份（评审 F4 口径）

* **不写死 serve 侧事实**：判据是「**配置不可开课**」，不是「serve 已跳过」——在跑的课被改坏也会红
  （restart-only 改动 mid-run 不生效）、trainer 没起也会红。detail 明说「正在跑的课不受影响」。
* **不提供一键恢复**：恢复动作是「改课程文件」（代码编辑）——控制台没有、也不该有那个按钮（§2.2）；
  但必须写清「改好会自动重试开跑，**不需要重启 trainer**」，否则人改完发现课不动会以为红条在说谎。
* **ack 身份 = reason 原文**（`alertAckKey('course-startup', course, reason)`）：改了但没修好 ⇒ reason 变
  ⇒ 新事件 ⇒ **重新弹**（不得用 mtime 或纯课名）；自动消失靠 P0 复活后的 `ok=true`（不靠人点「知道了」）。

**回归**：`dashboard/tests/web-loop-queue.test.ts`（blocked 不退化 / 旧 python 缺字段 / pill 红与悬停 /
上色）· `dashboard/tests/web-alert-dock.test.ts`（恰好一条 err / ok=true 零条 / ack 后消失 / reason 变
再弹 / 按课过滤 / SSR 真的进坞）· `dashboard/tests/server-api-loop-queue.test.ts`（解析透传）。控制台侧
取值域与旧的七类告警（宕机/收官/PPO 停摆/离线段/编辑被拒/只读）关系：第 8 类，与它们同级排序。

---
## §29 evalBoard 停用：缺省关 + 账本冻结（plan/dashboard-memory-evalboard-off，2026-10-05）

**触发**（用户 2026-10-04）：首页 EvalBoard 摘要、`/eval` 页、每 30s 的 auto-ladder 是控制台请求路径
上最后一块「常驻聚合」；用户决定**停用**——先关，**不删代码、不删数据**（R4）。

**开关**：`BCITY_EVALBOARD`（`src/core/feature-flags.ts::evalboardEnabled`，**缺省 `0` = 关**，
`=1` 打开全部四处）。开关**只在服务端读**：`src/web/**` 不得出现 `process.env`（`Bun.build` 的
`define` 不带它 ⇒ 进了客户端 bundle 就是浏览器 ReferenceError）；开关信号随 `/api/state` 的
`evalboardEnabled` stamp 下发（与 `isBc` 同机制）。惰性读、不热更 ⇒ **改 env 要重启控制台**。

**四处接线**（决策全在 `server/eval-board/routes.ts`；`server.ts` 零 `buildEvalBoardView(` 直调）：

| 位置 | 关（缺省） | 开（`BCITY_EVALBOARD=1`） |
|---|---|---|
| 首页摘要 `EvalSummary` | `app.tsx` 不挂载（服务端 stamp=false ⇒ 挂载点不进 SSR） | 原样 |
| `GET /api/evalboard` | `{ disabled: true, message, flag }`（**零 compose**） | 原样取数 |
| 30s auto-ladder ticker | 不起（`shouldStartLadderTicker()`，计数 `ladderStarted`） | 起 |
| `GET /eval` | 说明页（**不注入任何 bundle**；`eval-app.tsx` 自己会轮询 API） | 原样（`/eval.js`） |

**数据在哪 / 保全**：账本 = `dashboard/data/evalboard/**`（`games/*.jsonl`、`eval_log.jsonl`、
`runner_state.json` 等；`EVALBOARD_DATA` 可改根）。停用**只关读面，不删不改任何数据**。

**账本冻结（已裁决语义，评审 R2-2）**：`composeEvalBoardView`（`view.ts`）是
`ingestCourseEvalLog` 的**唯一生产调用者**（`view.ts:146`），而它只在视图路径上 ⇒ **停用 = 入账停**：
停机期间新写入的 games 行**不会**被 ingest 进增量索引（`tmp-clean.py` 的 14 天回收针对 tmp，
不含账本）。**本阶段接受冻结**（R4 的目标是内存，不是「轻量常驻」）；「先 ingest 再归档」的
持续入账归**阶段二**账本归档 CLI（plan W7′–W9′）。术语：**账本归档**（本 plan，gzip 分片）
≠ **课程封存**（`archive/courses/`，另一套机制，见 `DECISIONS §2026-09-26-course-archive-compress`）。

**与 in-loop eval 的边界**：停用只影响**控制台读面**（面板 / API / 说明页 / ticker）。训练侧
in-loop eval（云机 eval、`evalA`、§28 的 offline-eval-backfill 补评）**完全不受影响**——它们不
经过 evalBoard 视图路径；只是其新读数在停用期间**不进控制台账本**（上一条冻结）。

**怎么开**：启动控制台前设 `BCITY_EVALBOARD=1`（如 `BCITY_EVALBOARD=1 bun run dashboard`），
重启后四处一起回来，账本从当前偏移继续入账。

**落点**：`src/core/feature-flags.ts`（新）· `server/eval-board/routes.ts`（新：决策 + 计数器 +
文案单一来源）· `server.ts`（三处接线）· `web/app/app.tsx`（挂载点门控）· `web/render.tsx`
（`renderEvalNoticePage` + shell 条件 `scriptSrc`）· `web/view/console-types.ts` +
`server/api/state-view.ts`（stamp）· `src/web/theme.css`（`.tc-eval-off*`）· 回归
`tests/evalboard-disabled.test.ts`（13 用例）。

---
## §28 离线课补评：云机没回传 eval 时，hub 端用 LAN 集群补（plan/offline-eval-backfill，2026-10-04）

**触发**（用户 2026-10-04）：「离线课程，如果云机未回传 eval 结果（云机可能未启用 eval 以节省
CPU/墙钟），则在 +3 it 的权重回传后在 hub 端使用 LAN 集群跑 eval。注意课程完成指定轮数收官时，
如果最后一轮需要 eval，也要执行。」

**病根**：云机 A 层 eval 是**可选项**（`remote/offline_boot.eval_on_cloud`，notebook 可关）；
关掉 = 整段期间**零读数**，而「谁来点这一枪」在云机不开 eval 时不存在——in-loop 评估在云机自己
的进程里，本机主循环又不在场（离线课本机不跑训练）。日常评估点与收官轮就此留下读数缺口。

**语义（两条已裁决口径）**：

| 场景 | 判据 | 动作 |
|---|---|---|
| +3 宽限 | 评估点 `N` 的权重回传后，该 run 已回传 `max(its) >= N + 3` 仍无 `(N, W16)` 的 `eval_summary` | 补评 `N`（给云机自己的 eval 留 3 轮赶回时间；已回来 ⇒ 跳过） |
| 收官 | `end_it_reached` 时最后一个评估点（`floor(it_end / eval_every) * eval_every`，且已在 `its` 里）缺读数 | **不等宽限立即补评**（后面没有轮次可以等）；非评估点收官轮不评 |

`W16` = 回传轮 `row.json.weights_fp` 前 16 位（缺则按权重文件 sha256 现算）；权重取回传树
`remote-jobs/offline/<run>/it-NNN/weights.json`（首选）或交付镜像 `deliver/<run>/it-NNN/`。
动作 = `launchEvalA`（与按钮 / 开课基线 / 导入后评估**同一条**链：LAN 节点直派 + 本机份额、
同语料、同账本、同去重）；进程内 evalA **串行队列** ⇒ 每拍至多启动一个（候选按 `(N, run)` 升序；
手动连点多个 it 的按钮也在此排队，单槽语义不变——任一时刻恰一个子进程，互斥键持有到队列排空，
见 `DECISIONS.md §2026-10-06-goalnn-evala-serial-queue`）；
补评后由账本 summary 自然去重；失败按 `(课, run, N, W16)` 指数退避（10min 起、2h 封顶）。

**为什么住控制台 TS（而不是 hub/python）**：启动 evalA 的唯一入口（spawn + `eval:A` 互斥 +
日志）住在 `server/eval-a-run.ts`；hub 是独立 python 进程、同层不得 import `trainer`，也没有
spawn/互斥/日志持有者（plan §2.3-N4）。

**落点**：`server/offline-eval-backfill.ts`（新：纯选择 `selectOfflineEvalRounds` + 增量账本
索引 `EvalLedgerIndex` + 编排 `createOfflineEvalBackfill` + 生产单例）· `api/overview.ts`
（`HubProbe`/`HubAdmin` 增 `offlineResults`——同一次 `/admin/offline` 探测里已有 results，
零新增网络）· `server.ts`（60s ticker + 启动先跑一拍，`unref`）· 逃生阀
`BCITY_NO_OFFLINE_EVAL_BACKFILL`。

**守卫用例**（`dashboard/tests/offline-eval-backfill.test.ts`，21 例）：宽限边界 / 非评估点跳过 /
收官（含 `it_end` 非倍数）/ 每 run 独立宽限 · 账本增量索引（截断重建 / 半行竞态）· 课程配置
（缺省与拒收同 `CloudEvalPlan` 口径）· 权重发现（回传树优先 / `row.json` 指纹优先 / 现算）·
编排（宽限启动 / 别的 wver 仍补 / 收官立即 / 镜像兜底 / 权重缺席跳过 / busy 不记退避 / 失败
指数退避 / 逃生阀 / hub 不可达 / 无语料整门跳过）· 接线闸（server.ts）+ 默认 hub 链路端到端
（假 hub 的 `/admin/offline.results` 经 `getHubAdmin` 直达收官补评）。**必红自查**两条：删宽限
判据 / 删收官分支 ⇒ 对应用例红。

**门槛**：dashboard typecheck 绿 + **1375 pass / 0 fail**（新 21 例）· 根 `bun run check`
**2353 pass / 12 skip / 0 fail** · `bun run build` 过；训练侧零 diff（本批不碰 `nn-training/**`）。

## §27 worker 身份命名来源（指针，2026-10-04）

控制台贡献度 PPO 组的身份列（`kaggle-t` / `colab-t` / `aistudio-o` / `local` …）由 worker 侧自动
命名，判据、守卫与盲区全文见 `docs/nn/remote-transport.md` §66。**面板零改动**：新名不含 `:`，
2026-10-03 落地的 `machineOf`（按机器归并、剥 `:pid`）对它是恒等；旧 `hostname:pid` 行不映射、
不隐藏（用户裁决 ②）。

## §26 theme.css 热加载：改样式不必重启控制台（2026-10-04）

**触发**（用户 2026-10-04）：`theme.css` 走 Bun 文本 import（模块级、由 SSR 内联）——
「服务端进程不重启就不重读。能否改为支持修改后热加载？」

**病根**：`web/theme.ts` 的 `import css from './theme.css' with { type: 'text' }` 在
**模块加载时**读一次并进 Bun 模块图缓存；SSR 只消费这份常量 ⇒ 改样式必须重启进程
（刷新多少次页面都是旧样式）。

**修法（现读 + 注入，两层）**：

| 层 | 落点 | 职责 |
|---|---|---|
| 读 | `server/theme-css.ts`（新） | `makeCssHotReader(cssPath, deps)`：每请求 1 次 `statSync`（微秒级），`mtimeMs` **或** `size` 变了才重读，没变零读盘；读不了 ⇒ 上次好值优先，从未读到 ⇒ 构建期 `pageCss()` 兜底。判据与 `serveBundle` 的 `bundleMemory` 同款。 |
| 注 | `web/render.tsx` | `shell(...)` 多一个 `css` 参数；`renderConsolePage` 经 `ConsolePageOpts.css`、`renderEvalPage`/`renderLogPage` 经 `PageShellOpts.css` 注入；缺省仍是 `pageCss()`（测试/旧调用方逐字不变）。`server.ts` 三处页面渲染口全部传 `livePageCss()`。 |

**边界说明**：
- **分层**：读盘只能住服务端（`web/**` 禁 `fs`/`node:`，`architecture-layering.test.ts` 扫描）；
  客户端 bundle 不消费 `theme.ts` ⇒ 本来就没有第二条 CSS 通道。
- **粒度**：已打开的标签页要**刷新**才换样式（CSS 只随 SSR 首帧下发）；「无刷新热替换」需要
  另开通道，现阶段不做。
- **预算**：每请求 1 次 stat，不碰聚合/不读大文件（reload-perf 的请求路径纪律不破；G1 计数为 0 照旧）。

**守卫用例**（`tests/server-theme-hot-css.test.ts`，8 例）：mtime 前进重读 / 未变零重读
（读计数不增）/ ★ size 第二判据 / 读不了退化 / 生产单例指向真文件 / 注入替换构建期内联 /
不注入行为不变 / 接线闸（server.ts 全部渲染口都注入 `livePageCss()`，新增页忘注入 ⇒ 红）。

**落点**：`dashboard/src/server/theme-css.ts`（新）· `web/render.tsx` · `web/theme.ts`（头注）·
`server/server.ts`（三处渲染口）。**门槛**：dashboard typecheck + 全量 **1354 pass / 0 fail** ·
`build:ui` 三份 bundle ok。

## §25 控制台请求路径「零聚合」+ 聚合增量入账（plan/dashboard-reload-perf，2026-10-03）

**触发**（用户 2026-10-03）：「dashboard 现在重载缓慢，大概要 ~10s……我怀疑是新加的云机 worker
贡献度引入的」+「dashboard 进程还占用大量内存，一起排查」。

**三条根因**（逐条带代码位置）：

| # | 根因 | 位置 |
|---|---|---|
| **R1** | 贡献度聚合被放进**请求路径**裸调，绕开 WC-plan §1.3 已裁决的「挂既有 SWR」 | `server/api/state-view.ts` 的 `contributionBrief` 段（每请求 walk 37ms + PPO 8.8–100ms） |
| **R2** | 聚合是「全量重算 + 全文读」：`walk()` 在 memo 判断**之前**（命中 memo 也付 37ms）；`≤2MB` 的 meta 走 `readFileSync(...).split('\n')`（27MB 文本 → 13 万行数组 ⇒ 峰值 +116MB） | `server/pool-history.ts::aggregateNodeHistory` |
| **R3** | PPO 侧 `listCourseLedgers()` 无 memo，且 memo 判定在读取**之后** | `server/contribution.ts` |

**纪律两条**（本节的规范部分）：

1. **控制台请求路径不得做聚合**。聚合 = 读盘 + 全池合并，是**机群级探测**，必须挂在既有 SWR
   （`fleetProbeCache` 单条目）的后台刷新器里；请求路径只读缓存值。贡献度缩略的落点是
   `FleetProbes.contributionBrief`（`computeFleetProbes` 顺手产出）；`inflight` 用
   `peekHubAdmin()`（`hubCache.peek()`，**不** await 探测）取上一拍值。
   - 守卫用例：`tests/server-api-state-view.test.ts` 的「G1：暖缓存后调用计数 = 0」+
     「G1 反向守卫（源码级禁裸调）」+「A6 护栏（不得 await getHubAdmin）」。
2. **聚合必须增量 + 有界读 + 可合并桶**。指纹未变零读；变大只读 `[offset, size)`（分块游标，
   禁 `split`）；回退/重写/水位后退 ⇒ 该流全量重建（**禁反向扣减**）。落桶结构是顺序敏感的
   （尾窗口 ≤10/≤50、`>=` 决胜、环 push/shift）⇒ 增量入账必须走**可合并桶**（每流局部截尾 +
   归并再截尾，引理：全局尾 K ⊆ 各流尾 K），且流序 = 目录名升序（canonical，不用 mtime 序）。
   - 守卫用例：`tests/server-pool-history.test.ts` 的 G2 零读 / G3 增量与全量逐字段相等 /
     G4 回退不双计 / A2 水位翻转 / 扫描 memo / 尾窗口 canonical / 源码结构守卫。
   - **水位会翻转**：`counted = !(it > baseIt)`，而 `baseIt` 来自轮末账本 ⇒ 未结轮的行要挂
     `pending`，水位前进时翻成计数行（环内 `counted` 同翻）；水位后退 ⇒ 全量重建。
   - **truncated 流（>2MB）不做增量累计**：保持「每次重读尾部」，否则「只读尾部」与「累计全史」
     两条口径打架、28.1/15.6MB 两条流的数字必变。
3. **两个消费者共用一份扫描**：`scanPoolStreams()`（`pool-history.ts` 持有 fs 层唯一实现）
   一次 walk 产出 meta + 课程账本两组候选；PPO 与采样聚合各扫一遍 = 同一事实两份真相。
   - 守卫用例：`tests/worker-contribution.test.ts` 的「W3-① 源码结构断言」+「W3-③ scans 只增 1」。

**冷启动保证**：`server.ts` 的 `await reconcileWatch()` 链（→ `getSlowSnapshot` →
`getFleetProbes` → `computeFleetProbes`）**先于 `Bun.serve`**；刷新器首拍是 `void run()`
（fire-and-forget），**不是**保证。

**验收工具**：`dashboard/tools/perf-probe.ts`（人跑，不进 CI；基线数字落 plan §1/PR）。

**指针**：plan `plan/dashboard-reload-perf.plan.md`（评审修订版，A1–A6 处置）·
DECISIONS `§2026-10-03-goalnn-request-path-zero-aggregate`。

## §24 告警坞全局化：收官横幅按课成列 + 七类条目全部可关闭可复制（plan/dashboard-banner-global，2026-10-03）

**触发**（用户 2026-10-02）：「一个课程训练收官的横幅信息，现在只在切换到该课程时才能看到，
应改为全局可见」；「dashboard 所有横幅信息，都应该可关闭可复制」。

**改前现状**（7 类 / 8 条目）：收官横幅的读面是**单课单值**——`computeSlowSnapshot(cfg, course, …)`
只读请求课程那一份账本（`server/api/snapshot-cache.ts`）、`StateView.loopComplete` 是单值、
`loopCompleteAlerts` 只产 1 条；「可关闭」缺 4 类（收官 / PPO 排队超时 / 离线静默停摆 / 编辑被拒——
`actions: []` 或只有 resume），「可复制」**0/7 全缺**。

**语义裁决**：

| 裁决 | 内容 |
|---|---|
| **收官全局成列** | 收官是终态、没有动作、不会自愈（尾行不被顶掉就一直显示）⇒ 用「只弹当前课」等于让「它已经跑完了」在多课场景**不可达**。停机横幅的「只弹本课」（2026-09-14 定案）不动——它可恢复、且恢复动作只作用于本课。规则一句：**有恢复动作的瞬时态按课过滤；无动作的终态全局成列** |
| **聚合落层** | 放 `state-view.ts`（请求路径上的便宜结构），**不进**按课程键控的慢快照（否则全课聚合被按「请求课程」各缓存一份，切课即重算）；判活用**共享** `trainingLoop` 的全局事实（`scopeOf` 恒 `''`，一个进程服务所有课）；课程清单 = **已开课 ∪ 查看课**（同 `harvestTrainingCourseActuals` 的成本闸：几十门历史课账本在盘上，逐拍全扫是浪费），逐课复用 `loopCompleteFromLedgerTail` |
| **单值字段替换** | `loopComplete` → `loopCompletes: Record<course, LoopComplete>`（不保留双字段 = 不造第二份真相；server/web 同一批构建，无版本错位）；条目 `id: loop-complete:<课>`、标题带课名、按课名确定性排序 |
| **ack 一张表零回归** | 新 `alertAckKey(kind, subject, eventId)`；`cloudHaltAckKey` 改为**委托**它 ⇒ 停机键串逐字节不变（升级不重弹）；存储仍用**同一张表**（常量改名 `TC_ALERT_ACKS`、**值冻结** `tc.cloudHalt.ack`）——不新开第二张表、不写迁移。只读提示保留会话级字面键 `ro-banner-dismissed` |
| **复制纯文本** | `AlertItem.copyText` 必填，由 `withCopy()` 统一派生 = `title` + `detail` + `（课程 X · 条目 <id> · 严重度 <sev>）` 三行；`AlertDock` 每条渲染现成的 `CopyButton`（icon），与动作区**分区**（不抢主按钮位） |

**被否决**（评审两轮处置见 plan §11）：换停机 ack 键（= 让人重关一次红条，净回归）；新开第二张 ack 表 +
一次性迁移；把聚合塞进按课程键控的慢快照；保留 `loopComplete` 单值兼容（第二份真相）；给收官条造
「立即恢复」（第二份真相）；提高 `ALERT_DOCK_DEFAULT_VISIBLE`。

**落点**：`dashboard/src/server/api/{loop-complete,state-view,snapshot-cache}.ts` ·
`dashboard/src/web/view/{alerts,interaction,legacy-keys,console-types}.ts` ·
`dashboard/src/web/components/AlertDock.tsx` · `dashboard/src/web/app/app.tsx` · `dashboard/src/web/theme.css` ·
测试 `dashboard/tests/{web-alert-dock,server-api-loop-complete,cloud-halt-banner,web-ssr-readonly}.test.ts`。

**门槛**：`cd dashboard && bun run typecheck && bun run test` 绿（1317 pass / 0 fail）· `bun run build:ui` 三份 bundle ✓ ·
根 `bun run check` 2345 pass / 0 fail · `bun run build` ✓。

**指针**：plan `plan/dashboard-banner-global.plan.md`（评审修订版）·
DECISIONS `§2026-10-03-goalnn-dashboard-alert-dock-global`。

## §23 并行 worker 贡献度面板：承接面归属 + 两组不合并 + 机器×课程矩阵（plan/worker-contribution-view，2026-10-02）

**触发**（用户 2026-10-02）：「现在有七门课程并行训练，两个云端 worker 一起领任务。在这种场景下，
我想要在 dashboard 上有一个直观的方式查看多个并行 worker 的贡献度。」

**旧盲区**（两条数据链各缺一半，plan §1–§2）：

* **采样侧**（`dist-agent-meta.jsonl` → `aggregateNodeHistory`）只有绝对局数（`winRollout`/`winEval`），
  没有份额、没有课程维度、没有盯盘窗口；
* **PPO 侧**「哪个云端 worker 完成了几个 job」在任何账本里都不存在——`job_completed` 由**训练侧**写
  （`remote/hub_client.py::mark_job_completed`，字段只有 `{event, job_id, ts}`），身份只在 **hub 承接结果
  那一刻**可得 ⇒ W2 把归属定格进账本（契约见 `docs/nn/remote-transport.md` §55）。
  ★ **2026-10-12 补第三条腿（自主腿）**：自主盘领整段任务包、不走 job 队列 ⇒ 它完成的轮在 hub 账本里是
  `offline_artifact`（自带两个身份字段：claim 身份 + 可读名 `kaggle-o`）——见 **§37**（本节是 2026-10-02 的
  现场记录，不就地重写）。

**语义裁决**（用户 2026-10-02 已裁决；口径先定死）：

| 裁决 | 内容 |
|---|---|
| **两组永不合并** | 采样（单位：局）与 PPO（单位：job）各自成表、**各用各组的分母**；不做综合贡献分（机时不同、用途不同） |
| **角色隔离**（G9） | 归属**由来源决定，不由名字决定**：采样身份 = meta 的 `node`/`local`；PPO 身份 = 承接那一刻的 worker（`worker_tag()`；push 腿带 `push:` 前缀）。**同名不合并**——同一台机器既采样又做 PPO ⇒ 两条独立记录，分组渲染、绝不互相补数 |
| **课程维度只作 breakdowns 轴** | 不回到「按课缓存」模型（2026-09-26 解耦裁决不动）；按课聚合用**课名**（流目录首段 / 账本文件），**不用 `it`** |
| **缺数据「—」** | 分母 0 / 无数据 ⇒ 份额 `null` ⇒ 渲染 `—`（不是 0%）；`truncated` 必出脚注 |

**落位**（同一份聚合，两种形态；组件 `WorkerContribution.tsx`）：

* **节点页主体**（`NodeStats` 抽屉「节点统计」tab，`variant="full"`）：**份额列表 ⇄ 课程矩阵**同页切换 + 口径脚注；
* **首页节点区缩略**（`NodePills` 下方**另起一行**，`variant="compact"`）：两组 top-N + 组总量，点击跳节点页。
  缩略 = **同一份聚合的裁剪**（`compactSummary`），不是第二份计算 ⇒ 首页与节点页不可能对不上。

**列口径**：

* 采样组：`节点 · 份额 · rollout · eval · 失败`（份额 = 组内成功局占比；成功局 = rollout + eval，失败单列）；
* PPO 组：`worker · 份额 · 完成 · 晚到·白算 · 在飞`（份额 = 组内完成 job 占比；**实际投入 = 完成 + 晚到**）。

**数据来源**（`server/contribution.ts` = fs 层唯一实现；纯函数在 `web/view/contribution.ts`）：

* 采样：既有 `aggregateNodeHistory`（memo）⊕ `projectWindow` / 新增 `projectCourseBreakdown`；滚动窗从
  **有界子日事件环**重建（`DayBucket` 只有日级计数、无 per-event 时间戳，无法从日桶投影）；
  **★2026-10-06 修正（用户口径「剔除离线腿整段」）**：云机 offline worker 完成的轮**不进采样贡献**
  ——腿 = 课程账本 `offline_artifact` 的 it 集合（`pool-history.readOfflineLegs`），行在 `ingestLine`
  计数入口整行丢掉（日桶 / 滚动环 / it 分布都不进）；腿集合进聚合 memo 指纹，变化后清流态重读。
  PPO 组（`job_*` 事件）不经本模块 ⇒ 照旧统计。详见 `DECISIONS.md §2026-10-06-goalnn-offline-leg-sampling-exclusion`。
* PPO：逐课 `tmp/<课>/training_log.jsonl` **只读尾部**（4000 行，有界内存），`job_completed` 按 `job_id`
  join `job_result_accepted` 取 worker；`job_rejected` = 「晚到·白算」；进程内 memo（文件指纹 + 30s 下限，
  仿 `aggMemo`）——**不新增第二个缓存层**；
* 在飞：hub `/admin/queue`（既有 5s SWR，`inflightDetail[].worker`）。

**窗口**：既有 4 档（今天/昨天/7 天/全部）一字不改；新增 `近 30 分钟` / `近 2 小时` 两档**滚动窗**
（`NodeWindow.kind: 'day'|'rolling'`；环保留 `ROLLING_KEEP_MS` = 2h + 10min 余量，每节点硬上限
`ROLLING_CAP=20000` 条，触顶置 `rollingTruncated` 并在脚注显式标注）。

**脚注三行**：① 训练流数 + 课程账本数；② 任一 `truncated`（只读尾部）或 `rollingTruncated`（事件环触顶）
⇒ 显式警告；③ 时间 = 训练机本地时（`ts` 无时区）。

**单点依赖**：某课只有一个身份有贡献 ⇒ 矩阵列头显式 ◆（`soloSamplingCourses` / `soloPpoCourses` 两组分开算）
——并行训练里最贵的风险是「某门课只靠一个人」。

**历史不可补**：`job_result_accepted` / `job_rejected` **自本版起算**；此前的课程账本没有这两个事件，
读侧把无承接记录的 `job_completed` 保留成 `(空 worker)` 行（诚实呈现，不猜身份）。

**回归**：`dashboard/tests/worker-contribution.test.ts`（份额分母组内自洽 / 缺数据「—」/ 单点标记 /
角色隔离同名不合并 / 缩略一致性 / 滚动窗 / 课维度 / PPO join / SSR full+compact / NodePills 接入，12 例）；
`nn-training/tests/hub/test_worker_attribution.py`（见 `remote-transport.md` §55，5 例）。

---
## §22 顶部课程 pill 精确化：hub 派发四态 + 龄 + 未登记持有者点名（plan/course-pill-precision，2026-10-02）

**触发**（用户 2026-10-02）：「优化 dashboard 顶部课程 pill 的显示状态，需要结合多课程 prefetch
机制，精确显示课程状态」；同日追加：「h4-aim-k10/k25 已经训练完成，但是 pill 仍显示『推进中』」。
两条独立链：

1. **盲区**：pill 的在线课五态（等回传 / 采集中 / 推进中 / 空闲 / …）全是**本地进度词**——回答
   「训练循环在等什么」，不回答「hub 上这份活归谁、多久了、有没有人要」。h4-aim-c0 的现场
   （持有者有心跳地按住首个 job 27 分钟）在 pill 上只会说「等回传」，与正常回传无法区分。
   hub 侧补的两个事实（in-flight 龄 + 预取窗口）见 `docs/nn/remote-transport.md` §54。
2. **收官误报**：「跑满」在只读读面拿不到 `iters`（修正见 `docs/nn/training-stack.md` §28）⇒
   `state='done'` 分支在 RL 课上从未点亮。控制台**不新增判据**：python 给 `state='done'` 后
   pill 既有的「已收官」（gray）自动点亮；只把该分支 title 从「重新开课」改成「**停→开**」
   （与 RL 收官不清开课标记的续跑入口一致——不能把收官课从 pill 去掉）。

**状态机**（`view/loop-queue.ts::coursePills`）：1–7（视图不可用 / 已暂停 / 已收官 / 已中止 /
待进程 / 意图未生效 / 离线两态）一字不动；当且仅当「在线 ∧ hub 可达 ∧ `hubSeen` ∧（在飞 ∨
排队）」时，原 8–11 改由 **hub 派发事实**说：

| 状态字 | tone | 判据 |
|---|---|---|
| **PPO·卡住 Nm** | r | 有在飞 ∧ 最老 `claimedAgo > PILL_STUCK_SEC` ∧ **没人开算**（开算后的时长是活，不是卡） |
| **PPO·云机算 Nm** | y | 有在飞 ∧ 至少一份 `computingAgo` 非空（龄 = 最老的**开算**龄） |
| **PPO·已认领 Nm** | y | 有在飞 ∧ 全部 `computingAgo` 为空（认领后要取包/下 payload；龄 = 认领龄） |
| **PPO·已发布** | y | 训练侧 `inflight`（已发布未回传）∧ hub 这一拍没有该课读数 ⇒ 认领状态未知（**不**说「等回传」，那会被读成已有人接单） |
| **PPO·无人取** | y | `inflight=0 ∧ queuePending>0` ∧ 该课**不在**预取窗口 |
| **PPO·预取** | g | 同前但在窗口内 |
| （旧 hub 无 `peeked`）**PPO·排队** | y | 窗口不可知——退化为「排队」，**不**说「无人取」 |

★ 2026-11-02 词法重定（用户报障「状态经常不对 / 推进中是什么意思 / 还没 worker 接收就显示等回传」）：
状态词统一成 **`环节·归属`** 语法（`PPO·云机算` / `门禁·本机` / `采集` 不带归属，因为 rollout
可能在本机也可能在节点）。三个洞同时补：

1. **认领 ≠ 开算 ≠ 在算**：旧版把「已发布」直接说成「等回传」（训练侧的 `inflight` 只是
   commit journal 里「已发布未回传」），于是还没人领的 job 也显示「等回传」。现在 hub 的
   `claimed_ago` / `computing_ago` 分别说成 **已认领** / **云机算**；两者都读不到时只说
   **PPO·已发布**（悬停明写「谁在算未知」——不编）。
2. **「推进中」退役**：它来自 `waiting.kind=ready`（盘上没有外部等待），原本什么也没说。
   现在按 `lq.current` 的下一步说成本机的环节：`PPO·待发布`（下一步是 ppo——`PPO·本机` 会与
   `PPO·本机算` 读混）/ `门禁·本机` / `记账·本机` / `评估·本机` / `导出·本机` / `收尾·本机`
   （13 步 → 人话只在 `course-status.ts::stepStage` 一处）。
3. **「空闲」→「本轮无待办」**：旧词听着像故障解除，实际是「账本已结算 / 还没起第一轮」。

词表说明只一份：`PILL_WORD_GUIDE`（首页 pill 组左侧的 `?` 签悬停即它，与文档同句）。

两条连接：① **jid 连接**：训练侧 `inflight[].jid` ↔ hub `inflight[].job_id`——对上 = 远端；
对不上 = **本机 PPO**（显示「PPO·本机算」并**压过**队列态：本机在算 + 远端队列有活时
不得误读成「没人取」，评审 P2）；旧训练侧 WAL 无 jid ⇒ 不做连接、不判本机。② **预取窗口**代理
「有效窗口 = `min(prefetch_depth, 开课数)`」（plan/transfer-residual §1.5）。`pickOldestInflight`
按认领龄取最老一条；全缺 `claimed_ago` 不升级为「卡住」（不编龄）。

**展示常量**：`PILL_STUCK_SEC=300`（= `CLAIM_TTL_SEC`：连一个租约周期都走完还没回传，与稳态
wall 58–73s 差 ≥4×）；`PEEKED_WINDOW_SEC=60` 由 hub 侧给（§54）。`PILL_STUCK_SEC` 是**展示层
常量**——不得被 hub / 训练侧 import。龄写法统一走 `fmtAge()`（`<60s` 省略、`<60m` 用 `Nm`、
其余 `Nh`），状态字与龄分开两个 span（`tc-tpill__state` 单行不换行）。

**title（悬停全因）**按 §3.3 顺序拼：派发事实（holder / 认领龄 / 开算龄 / 心跳龄）· 是否
**未登记持有者**（holder 不在 rl-config `nodes[].gpu_push` 的 id 集里——输入 =
`stateView.workerRegistry.workers[].id`，评审订正：**不是** hub 探活 `pushMap`）· 队列深度 + 队首
jid · 预取窗口（在/不在/不可知）· 训练侧 waiting 原文 · 停课说明。

**口径对齐（`detectPpoQueueStall`，plan §6）**：告警坞的 PPO 红条与 pill 的「排队·无人取」说的是
**同一件事**（有活、没人认领）——词在 `loop-queue.ts` 定义一次（`NO_TAKER_LABEL`），两个面引用
同一常量（`alerts.ts` title = `PPO ${NO_TAKER_LABEL}：…`）；分工是「pill 说状态（立即）· 告警坞说
升级（≥5min，`PPO_QUEUE_STALL_MS`）」。`STUCK_LABEL`（「卡住」）是**另一类**（有持有者但无进度，
告警坞结构上看不见——盘上有 `claimed` 即跳过），红条 detail 主动点名它与本条的区分，防两类被读成
一类；两处实现**不合并**（判据源不同：hub 观测 vs 盘上 job 目录 + 账本）。回归：
`web-alert-dock.test.ts`（同词 + 划界 + 旧词不回流）· `training-pills.test.ts`（常量面锁死）。

**数据面**：`parseHubQueue`（`course-overview.ts`）补 `halt` / `inflightDetail`{jobId, worker,
claimedAgo, computingAgo, heartbeatAgo} / `nextJob` / `peekedCourses`；`CourseOverviewRow` 增
`stuckSec: number | null` 与 `peeked: boolean | null`（**三态**，评审 P1：布尔无法区分「旧 hub
没字段」与「确实不在窗口」）。旧形状缺字段 ⇒ `null`/`false` 不炸。上屏：`TrainingPills.tsx`
pill 内加 `{p.age}`（可空）+ `aria-label` 带龄；`app.tsx` 传 `registeredWorkers`。

**门禁**：`dashboard` typecheck + 全量 `bun run test` **1264 pass / 0 fail**；`bun dashboard/src/server/build.ts`
三 bundle ok。新增/扩：`training-pills`（四态 + 龄 + 三态 `peeked` + 本机优先 + jid 连接 +
未登记点名 + SSR 带龄上屏 + **收官课留在 pill 名单但出「在训」计数**（S6，假 registry 造活
scheduler）+ buildStateView 收官口径）· `server-api-overview`（新字段解析容错）。既有 pill 用例
断言零修改（只新增）。

---
## §21 门禁停机开关去课程化：顶部开关写平台文件 + 「意图 / 实际生效」两栏（2026-10-01）

训练侧契约与后果（优先级 / `until` 读时求值 / 离线腿短路）→ `docs/nn/training-stack.md` §27。
控制台这一半：

* **新增 `stack/gate-halt.ts`**：`readGateHaltIntent` / `writeGateHaltIntent`（**原子写**：`tmp` + `rename`——
  旧实现是 `writeFileSync` 直写，训练侧可能读到半截）/ `readGateHaltApplied` / `buildGateHaltView`。
* **删掉课程级三件套**：`specs.ts::gateHaltModePath` / `readGateHaltMode` / `writeGateHaltMode` 与
  `trainingLoopSpec` 的每课 `--gate-halt-mode` 注入（留半个写面 = 双事实源）。路径住
  `core/paths.ts::gateHaltPath()/gateHaltAppliedPath()`（`BCITY_GATE_HALT[_APPLIED]`，与 loop-control 同形、惰性取值）。
* `route.ts`：`setGateHaltMode` 写平台文件（`untilHours` 三态：**缺省 8h** / 显式 `null` = 不限时 / 正数），
  **忽略 `course`** 并记一行「已废弃」；`getGateHaltMode` 降为只读探针（仍在 `READONLY_ACTIONS` /
  `VIEW_ONLY_ACTIONS` 里）。
* `/api/state.gateHalt`：`{intent, applied, error?}` 两栏（组装点 `api/state-view.ts`；类型
  `web/view/console-types.ts::GateHaltStateView`——字段名沿用 python 回执的 snake_case，
  同一份 wire 契约不做第二套命名）。
* `app.tsx`：**删掉** `[viewCourse]` 依赖的拉取 effect 与 `localStorage['tc.gateHaltMode']`
  （评审 P0-5：拉取失败/过期后旧值会让界面显示 notify 而训练按 halt 跑——**两栏显示**正是为了把
  这种分歧摆出来）；改读 `stateView.gateHalt`，切 notify 才出时长档（2/4/8h/不限，缺省 8h）。
* **展示件住 `web/view/gate-halt.ts`**（时长档 + 两栏文案）：web 侧不得 import `stack/gate-halt.ts`
  （那份 import `fs`，链进客户端 bundle 会在构建期炸）；`tests/architecture-layering.test.ts` 钉分层。
* 测试：`tests/gate-halt-platform.test.ts`（9 例：写平台文件 / `until` 三态 / 400 不写盘 /
  course 被忽略 / 原子写无残留 / 两栏 / 坏文件各自降级）· `tests/push-config.test.ts`（防回流：
  三件套与 argv 不得复活）· `tests/training-shared-trainer.test.ts`（`gate_halt_mode` 进 legacy 清理名单）。

## §20 指标表「击杀/残血/承伤·杀/道具/耗时」丢了一大半：抄录只发生在「谁在屏幕上」（2026-09-28）

用户报障：「两课并行，`h5a-earlydmg` 能看到所有 it 的数值和趋势图，`h5b-clean` 却丢了一大半」，
随后补充「h5a 也有部分丢失」。

### 根因（数据流）

那五列与它们的趋势序列**不是账本字段**，是**扫盘现算的派生值**：

* `iters.ts::readIterMetrics`（`/api/state` 的唯一调用点）→ `readRoundActuals` 扫 `it<N>` 下的
  单局 `manifest.json`（云机腿优先 `it<N>/per-game.json`），聚合结果写
  `<traj>/.pool-actuals-cache.json`（键 = iter + 账本行 `time`）；
* 但 `state-view.ts` 只对**查看课程**算它（`course = ?course || effectiveCourse`），后台刷新器
  只暖组件/节点/阶段；而训练侧每轮 `_rotate_cleanup` 按 `keep_iters`（rl-config 缺省 3）删
  `it<N>`，两课又都是 `rollout_src=local`（逐局遥测只活在 `it<N>` 里）⇒ 没被看过的那门课的
  轮次到第 4 轮就永久空白。

### 实测证据（两个缺口互补）

| 课 | 缓存覆盖 | 抄录时间窗 |
|---|---|---|
| `h5a-earlydmg` | 1–21 连续，缺 **22–25**，再有 26–28 | 09:31–10:02；10:11–10:15 |
| `h5b-clean` | 4–6，缺 **7–17**，再有 18–25 | 09:36–09:39；09:58–10:10 |

h5a 缺的 22–25 ≈ h5b 被抄录的窗口，h5b 缺的 7–17 ≈ h5a 被抄录的窗口；缓冲条目的 `time` 与
账本行逐字相同 ⇒ 是**实时抄录**。若只是「控制台没开」，两边会同时缺——不是。旁证：盘上只剩
h5a `it1/it26–29`、h5b `it1/it23–26`，`remote-jobs` 也只留最近 3–4 个 job。缺的轮在盘上已无任何
带击杀/承伤的产物（`dist-agent-meta.jsonl` 是唯一跨轮存活的逐局遥测，但只有 win/elapsed）
⇒ **不可恢复**。

### 修法（控制台侧，训练侧不动）

`snapshot-refresher.ts` 新增 `harvestTrainingCourseActuals()` + **独立 15s 节拍**（不挂在慢快照那次
`run()` 上——那样会被节点 ping 的 1.2–2.5s 超时预算拖住，抄录赶不上轮转），对**所有已开课**课程
（`training-enabled.txt`，与训练侧同一道闸）跑一次 `readIterMetrics`（副作用就是缓存写入）——
把「看见」从人手上拿走。两道闸控成本：

① 只抄在训课（几十门历史课的账本永远在盘上，逐拍全扫是真浪费；训练一停就不再轮转，停课后打开
   控制台现算来得及）；
② 账本 stat 签名（`size:mtime`）未变 ⇒ 跳过，**但只在上一轮把该课所有轮次都抄到了时才跳过**：
   云机/回传腿的 `it<N>/per-game.json` 与账本行是同一次落地的，先后顺序不保证，早一拍抄到 null
   若不再重试就永远是空白（那正是本函数要治的病）。有缺口 ⇒ 抹掉签名、下一拍重试。

**实测成本**（h5a/h5b 真账本，30/29 行）：冷抄（首次扫 ~165 个单局 manifest）186/162ms，全命中
27/24ms，签名闸命中 0ms。

### 验证

`dashboard/tests/server-metrics-harvest.test.ts` 4 例：未被查看的已开课课也抄录、且轮转删掉
`it<N>` 后四列仍在（端到端：抄录 → 删 `it1` → `readIterMetrics` 仍出数）· 未开课课不抄录
（请求路径照常现算）· 账本未变 ⇒ 第二轮零抄录且缓存逐字节不变 · 账本行先到/画像后到 ⇒ 下一拍
重试。dashboard `typecheck + test` 1225 passed、根 `bun run check` 绿。

### 留白

**已经丢掉的轮次补不回来**（h5a it22–25、h5b it1–3/7–17，见上）：盘上没有任何带那五列字段的
产物，控制台刻意留空白而不是补 0（缺数据与真零不是一回事）。要根治得让训练侧把逐局画像写到
**跨轮**的位置（像 `dist-agent-meta.jsonl` 那样），属训练侧改动，另议。

---
## §19 新增「课程」页（`/courses`）：全部课程一张表 + 封存入口（2026-09-27）

用户报障起头：「课程封存机制开发完了，但 dashboard 上看不到操作入口，该怎么操作？」——查下来
落点确实只到 **API/CLI**（`POST /api/archiveCourse` 默认 `--dry-run`、`python -m biz.course_archive`），
plan §4 S3 只把**读面**进了控制台（`stateView.archived` → 总览底部折叠分组），操作面没有按钮；
而总览那张课程矩阵**只列在训的几门**，于是「哪些课存在 / 该封存谁 / 下一步做什么」三件事在界面上
都没有读面（`tmp/` 实测 28 GB 里的 27.3 GB 是 17 门课程目录）。

### 交付物

* **新页 `/courses`**（`PageKey + PAGES + NAV_ITEMS`，侧栏新分组「控制」）：
  ① **全部课程表**——在训（开课标记）/ 已停 / 未落盘三类合一张表，列：状态（**矩阵同一个词表**）·
  开课标记 · 账本指针 · 在等什么 · **最后写入**（`tmp/<课>/` 的 mtime：最久没动的排最后，那批正是
  该封存的）· 动作；过滤档默认「有活体」（60+ 门仅课程文件的档条目会把在跑的那几行挤出首屏）。
  ② **封存区**——只读 `archive/courses/<课>/archive-manifest.json`（形态 / it 区间 / 可复算与否 /
  关键轮 / 档案路径），与总览那个折叠分组同一事实源。
* **行内动作**：查看 · 开课（带课程级选项与**封存课起点**选择器的弹窗）· 停课 · 暂停/恢复 ·
  hub 切离线/在线 · **封存**。
* **封存两步**（顺序即契约的界面化）：点「封存」先跑 `--dry-run`（零写零删），把**清单与字节账**
  留在页面上（保留几件 / 删几件 / 释放多少 MB）——预演结果**不进 flash**（一闪而过、没法据此做
  决定），再点「确认封存」才带 `apply:true` 真搬真删；服务端 409（在训课 / 目录新鲜）原文上屏，
  控制台**不自己算第二份判据**。

### 两个新接口（都是 stat 级、不递归）

* `courseFacts(courses)` → `ConsoleStateView.courseFacts`：逐课 `{tmp, enabled, declared, lastWriteMs}`
  （`existsSync` + `statSync`，几十门课毫秒级；体积/文件数只有封存预演才给）。
* `doAction` 返回**整份** `ActionResult`（不只 `ok`）：预演的数字要拿给操作员做决定，
  而 flash 一闪就没；再开一个专用端点就是同一件事的第二条通道。

### 口径分工（不多写第二种说法）

| 列 | 口径 | 出处 |
|---|---|---|
| 状态 | 进程/hub：「本机·在训 / 未在训 / 云机·接管 / 本机·在训（hub 未注册）」 | `matrixStatus`（矩阵复用） |
| 开课标记 | `training-enabled.txt`（训练侧与 hub 的**同一个闸**）——它不是「进程在跑」 | `courseFacts.enabled` |
| 在等什么 | 训练侧队列 / 离线课的云机回传 | `waitingCell` / `offlineWaitCell`（复用） |
| 最后写入 | `tmp/<课>/` 的 mtime | `courseFacts.lastWriteMs` |

回归：`dashboard/tests/web-view-course-admin.test.ts`（行集/排序/列口径/封存可用性）、
`web-app-courseadmin.test.ts`（接线 + 两步顺序源码锚点）、`server-api-courses-facts.test.ts`（三态事实）、
`web-view-routes.test.ts`（路由/导航）、`web-ssr-console.test.ts`（`/courses` 真渲染两段都在）。

---
## §18 节点页「今天」整窗全空：聚合 memo 的时间下限被**每 5s 一拍的命中**无限续期（2026-09-27）

用户报障：「节点页『今天』的数据一直为空，实际一直在训练（rollout/eval 过万局）；『昨天』有数据。」

### 现场取证（长驻进程 vs 池根事实）

`curl '/api/pool?days=today'` 的 `sources` 只有 **16** 个流，全部是**昨天 17:49 之前就存在**的那些；
而池根里当天新生的 `tmp/h1-stop`、`tmp/h2-stop`、`tmp/h3-stop`（meta 1.4–3.0MB、逐秒在追加）
**一个都不在**。同一路径 `?fresh=1`（硬清探测 + `invalidateNodeHistoryMemo`）后立刻变成 **19** 个流，
今天窗口当场有数（self 8535 局 / mac 4658 局）。跑该聚合的进程 `bun src/server/server.ts` pid 31300
**启动于 09-26 19:52**——比那三个流的 born time（09-27 06:08 / 07:30 / 08:28）都早。

### 根因：`aggMemo.at` 是「上次**命中**时刻」⇒ 时间下限永不成立（滑动窗口反模式）

`aggregateNodeHistory()` 的进程内 memo 判定写作 `(nowMs - aggMemo.at < AGG_MEMO_MIN_MS || fp === aggMemo.fp)`，
**并在命中路径上 `aggMemo.at = nowMs`**。`snapshot-cache` 的机群探测（`computeFleetProbes`，5s 一拍）
与 `api/pool` 的探测层都在拍它 ⇒ 两次调用间隔恒 < 30s ⇒ 时间下限**永久成立**（命中即续期），
`fp === aggMemo.fp` 这一支**永远轮不到** ⇒ memo 冻结在**进程第一次计算那一刻**，此后新开的训练流
一个都看不见。「昨天有数」纯属巧合：冻结快照的覆盖范围正好到昨晚 17:49。

判据：**时间下限锚「上次计算时刻」；命中路径一个字都不改**（命中 ≠ 续期）。指纹相同仍与时间无关
（空闲零重扫）；指纹变了（训练在追加）才按「距上次计算」封顶重扫节奏。

### 修法

* `pool-history.ts`：`AggMemo.at` → `computedAt`（只在**计算**那一遍落），判定抽成纯函数
  `aggMemoReusable(m, fp, nowMs, minMs)`；`aggregateNodeHistory(nowMs = Date.now())` 只给测试注入可控
  时钟（生产调用方一个字不变），`resolveWindow(spec, nowMs, epochMs)` 早就是这个形。
* 回归 `dashboard/tests/server-pool-history.test.ts`：① `aggMemoReusable` 边界（同指纹零重扫 /
  29 999ms 内复用 / 满 30s 必须重扫）；② **稳态每 5s 调用 60s 内必须至少重扫一次**，且新开的训练流
  **≤30s 内上屏**。两条用例先红后绿（把命中路径临时写回滑动刷新 ⇒ ② 立刻红）。
* 顺带修同一文件里**日期钉死**的用例：`水位只作用于计数/样本…` 的窗口末刻写死 `'2026-09-26T15:00:00'`，
  而行时间戳跟真实日期走 ⇒ 次日必红（`resolveWindow('all')` 的 `toDay` 卡在昨天、当天行全被日键挡掉）。
  改取 `parseTsMs(tsAt(0, '15:00:00'))!`，与行同日。

### 运维口径（修完必须做的事）

memo 只活在**进程内**：改完代码要**重启控制台进程**才生效（旧进程仍在滑动续期）；
未重启前的应急口子是面板「手动刷新」/ `?fresh=1`（硬清 memo + 等一次重算）。
判据来源仍是池根事实（`sources[].mtimeMs`）：排查「今天是不是空的」先看 `sources` 里有没有当天的流，
再谈窗口/口径。

---
## §17 起 hub 很慢：回灌把**停掉的历史课**也逐课重试（2026-09-26）

用户报障：「dashboard 上启动 trainer/hub 需要等很久，似乎是以前停掉的训练课程都还要扫一遍？」
现场回执停在 `hubServer` 那一步，并刷出一串 `失败 x20-clutch: 需要合法 course（[]）与 mode(...)`
（连同 `x20-demo-mix` / `x20-dodge-l1` / `x20-firstkill` … 共 11 门）。

### 根因：不是「扫盘慢」，是**回灌按只增的意图表全量推**

`courseModes`（console-state）是**只增**表：开课写、停课写（`stopCourse` 推 offline 时也会落一份）、
热切写 ⇒ 停在 `tmp/` 下的历史课**永久**留着一份意图。而 `restoreCourseModes`（R3-2 的起 hub 回灌，
挂在 `startComponent('hubServer')` 的两个分支上、**同步 await**）逐条把全部意图推给 hub。

hub 的认课判据是**开课标记**（`hub/queue_discover.py::_course_dir_live` 与 `_serves_course`
都要求 `training-enabled.txt`）：没标记 ⇒ 按设计**必回** 400。于是每一门停掉的课都白烧整段有界重试
（`pushModeWithRetry`：首试 + 2 次重试 × 2s ≈ **4s/门**，**串行**）——11 门 ≈ **44s** 纯 sleep，
外加 33 次必然被拒的 POST 和一串看起来像坏了的「失败 x20-…」。

实盘对账（`tmp/*/training-enabled.txt`）：**标记存在**的两门（`x20-dodge-l3d2`、`x20-steady-cont`）
回灌成功，其余 11 门全失败——与报障日志一一对应。

### 修法：回灌的输入集与 hub 的认课判据**同源**

`restoreCourseModes` **只回灌已开课的课程**（`stack/courses.ts::courseEnabled`）；未开课的进
`RestoreResult.skipped`（**不是失败**），摘要如实写「跳过 N 门未开课（意图保留，开课即下发）」。
意图一个字不丢（仍在 `courseModes` 里，`stateView.courseModeIntents` 照旧供漂移徽标用），真正
开课时 `openCourse` 按弹窗选中的模式重新下发——与「开课标记才是 hub 的认课闸」这条既有口径一致。

判据本体从 `server/actions/course-lifecycle.ts` 搬到 `stack/courses.ts`（该文件头写着它是
「课程域共享判据、不断环」的家）：`course-lifecycle` 已 import `course-mode`，回灌要读标记只能
反向 import ⇒ 成环，故判据下沉。

### 不改什么

* **有界重试原样保留**：它是 2026-09-23 真机事故（新开课 hub 还没扫到就回灌）的解药，见 §14/§36
  ——只为省时间砍掉它 = 那条事故复发。
* 停课**不下架**意图（`stopCourse` 仍写 offline 供 hub 立即收闸）；不在回灌里用
  `GET /admin/courses` 反查 hub 课程表（会把「发现时序」竞态引回回灌路径）。

决策条目：`DECISIONS.md §2026-09-26-hub-mode-restore-enabled-only`；门禁：dashboard
`tests/course-mode.test.ts`（未开课 ⇒ 零 POST 零重试；跳过如实上摘要且不算失败）。

## §16 节点统计与课程解耦：合所有流 + 按天窗口 + `it` 只作内部过滤器（2026-09-26）

「节点是机群级资产」这句话控制台早就写在注释里（`/api/pool` “没有任何按课程的东西”），但数据层
一直只聚合 `tmp/**` 里 **mtime 最新的那一个** `dist-agent-meta.jsonl`（旧动机：避免旧训练流的
数千条历史淹没新数据）——节点页实际是「最近活跃那一门课」的页。本轮解耦（plan/
nodes-decouple-from-course.plan.md）：

* **数据源合并所有流**：递归扫 `tmp/` 下所有 `dist-agent-meta.jsonl`（课程目录 + 独立 eval run
  目录 `tmp/<name>.jsonl.run/`），逐流取**完成水位**（账本 `training_log.jsonl` 最后一个
  `iteration` 事件）只用于过滤「进行中那一轮」的行。
* **单一时间口径**：落桶按**本地日**（`byDay: 'YYYY-MM-DD' → node → DayBucket`），视图按
  `?days=today|yesterday|7|all|N` 切窗口。**课程内序号 `it` 不出现在任何展示字段**（跨课不可比，
  它只是服务端解析循环里的过滤器）。
* **一次算全量、切天纯投影**：`aggregateNodeHistory()`（与窗口无关，进 SWR 缓存）⊕
  `projectWindow(agg, w)`（纯函数）⇒ 切天零重算。预筛（整份文件 mtime 早于 `POOL_EPOCH_MS`
  才跳过）**钉在 epoch**，否则「切天零重算」不成立。
* **健康度 = 最新完成轮的贡献 vs 并发**（判据 `nodeHealth` 现成）：跨课「最新完成轮」按**完成
  时刻**选（`iteration.time`；读不出用 meta mtime 兜底）——**不是**比 `it` 大小。停摆课因完成
  时刻旧而自然落选。
* **两个容器各负责一层**：节点表（`/api/pool`）的「窗口内局数 `winRollout/winEval`」与 pill 行
  （`/api/state` 的 `lastContrib`）**共用同一份 `aggregateNodeHistory()`**；表格状态列改名
  **「成功率」**（窗口内最近 ≤10 次结算完成率），与 pill 的**「产能」**分列分名。

⚠ **两条容易踩的**：① meta 行的 `ts` 与账本 `time` 都是 Python `strftime` 写的**训练机本地时间、
无时区后缀**（UTC `toISOString()` 只出现在 `lastError` 的字符串前缀）；分桶前**禁止** `Date.UTC`。
② `poolStatus`（成功率）**函数不变但输入随窗口变** —— 用户可在表头看到「成功率随所选窗口变」。

**二轮评审补正（2026-09-26，同日）**：三处口径/代价现场核对后修正 ——

* **聚合进程内 memo**：`aggregateNodeHistory()` 加一层进程内 memo（池根 + epoch + 候选指纹
  〔路径/mtime/体积〕+ `AGG_MEMO_MIN_MS = 30s` **时间下限**）。两个消费者（`api/pool` 探测层、
  `snapshot-cache` 机群探测）**共用一份**；空闲时靠指纹零重扫，训练中靠时间下限把重扫节奏封顶
  （否则快照刷新器每 5s 重扫全池）。本机实测：15 个活跃流、其中 5 个 >2MB，冷算 ~0.23s。
  ⚠ 「131 个 `dist-agent-meta.jsonl` 文件」≠ 聚合的流数——扫描带**深度护栏**（`tmp/X` 与
  `tmp/X/traj`），`itN/` 子树不进去，实际命中 15 个。
* **水位只作用于计数/样本，时间戳取全部行**：`DayBucket` 两组字段口径不同（详见 `pool-history.ts`
  注释）—— `ok/fail/rollout/eval/results/elapsed/wall` 只收**已完成轮**；
  `lastOkTs*`/`lastFailTs*`/`lastError*`/`lastTs` 收**全部**行（可达性口径）。混用会把
  「轮前段就交完活、轮又长」的节点推回上一轮时刻，在 30 分钟可达性窗上从「慢」翻成「离线」
  ——正是 2026-09-11 报障的反面。
* **「最近失败」与「最近错误」同窗**：两者都按**近一小时**判定（此前 `lastFailTs` 无窗，靠
  「UI 只在 `lastError` 非空时渲染它」才看不出来）；ts 解析不出的行直接丢掉，不再静默落进
  1970-01-01 桶。
* 预筛锚点文件随**池扫描根**取（`<池根>/dist-agent/pool-epoch.txt`，默认路径逐字节不变）
  ⇒ 单测可端到端验预筛（此前只能测 `pruneByEpoch` 纯函数）；`/api/pool` 的流徽标改口径为
  「**扫描** N 个训练流」（N 与窗口无关，不再写成「数据来自 N 个流」）。

决策条目：`DECISIONS.md §2026-09-26-nodes-decouple-from-course`。

## §15 「在线/离线」收敛成**一颗开关**（本机配置 + hub 模式一起动）+ 第三源漂移徽标（2026-09-24）

用户 2026-09-24 报障：「离线课切回在线后，Kaggle 仍因缺 bun 拒单」。实锤：切在线后派出的 job
仍是 `"kind": "run"`（`tmp/<课>/remote-jobs/<job_id>/manifest.json`）。

### 根因：**同名不同义的两个「离线」只有一半能被那颗开关改到**

| # | 事实 | 出处 |
|---|---|---|
| F1 | 两个「离线」：hub 派发模式（`setCourseMode`：只写意图 + POST hub）与训练模式（`trainModeKnobs` → `courses.<课>.rollout_src=run` + `run_iters=-1`） | `server/actions/course-mode.ts`、`stack/specs.ts::trainModeKnobs` |
| F2 | 两者**各只有一条入口且不是同一条**：训练模式**只有开课**能写（运行中往 `start` 动作发 `trainMode` 被 400 拒），hub 模式有独立开关 ⇒ 只翻后者必然半状态 | `course-lifecycle.ts`、`api/route.ts` |
| F3 | job 的 kind 只有一个判定点：有 `plan_bytes` ⇒ `run`；有 `rollout_spec` ⇒ `iter`；都无 ⇒ `ppo` | `trainer/loop_steps.py::publish_job` 调用点 |
| F4 | bun 只在**云机自己跑 rollout** 时需要（`kind in ("iter","run")` ⇒ `run_iter_rollout` ⇒ `resolve_bun`） | `remote/worker.py`、`worker/iter_rollout.py::resolve_bun` |

### 决定（plan/train-mode-hot-switch.plan.md L1）

**那颗开关 = 唯一的模式开关**：`setCourseMode` ① 先落本机配置（同步写盘，python 每轮读的那份
rl-config）② 再推 hub 镜像。机制上不需要重开课：`_rollout_source` / `_run_segment_iters` **每轮**
各读一次 `common.distribution.load_dist_config()`（`trainer/loop_round_steps.py`），且控制台从不把
`--rollout-src` / `--run-iters` 传进 trainer argv（唯一传 `--run-iters` 的是 bundle 导出，只读快照）。

**语义边界（已写进回执文案）**：

| 档位 | 配置 | job kind | 节点要 bun 吗 |
|---|---|---|---|
| 离线 | `rollout_src=run` + `run_iters=-1` | `run`（本机不跑这门课：云机取包接手） | **要**（这是 `run` 的定义，不是 bug） |
| 在线（缺省） | 两键**都不在**（缺席 = local） | `ppo`（本机采样，云机只算 PPO） | 不要 |
| 在线 + 显式 `node` | `rollout_src=node` | `iter`（整轮上云） | 要（显式选择的代价） |

### 写面收口（**边界就是这几个函数**）

| 函数 | 干什么 | 写 `courses.<课>` 吗 |
|---|---|---|
| `pushCourseMode` | 只推 hub + 落意图（开课 / 停课 / 回灌共用） | **绝不** |
| `setCourseMode` | 那颗开关 = `applyTrainModeToConfig` + `pushCourseMode` | 写 |
| `applyTrainModeToConfig`（`actions/train-mode.ts`） | 唯一写面：域换算仍走 `trainModeKnobs` | 写 |
| `pruneStoppedCourseConfig`（`stack/course-knobs.ts`，停课清理） | 只删：`rollout_src='local'` 缺省档 + 空节点整条删（2026-10-02 用户口径） | **只删不写** |
| `restoreCourseModes`（起 hub 回灌） | 只推 hub —— 回灌不是用户动作 | **绝不** |

为什么必须拆：`pushHubMode`（开课/停课的 hub 推送，带 3×2s 重试）**就是循环调 `setCourseMode` 的**
⇒ 往那颗开关里塞写配置，会让**开课重复写盘 1–3 次**、还会把**停课**误翻译成「云机接手」。

### ★ 生效时机是**段边界**，不是「下一轮」

`run_iters<0`（离线缺省）时一段 job 覆盖 `it → end_it`（**课程末**），训练侧阻塞在
`_remote_ppo(..., wait_timeout_sec=8h)`。**切回在线在该段结束前完全无效果**——而这一段可能就是
课程剩下的全部。**不做抢占**是有意的（已经在飞的段不取消），所以回执与文档都写明了这条，
并指向立刻断开的把手：**停课 / 暂停**。

推论（运维口径）：想「只停 hub 派发、本机继续训」请用**暂停键**，切离线现在的含义是
**这门课交给云机接手**（本机在下一个轮边界干净收官，不再有「段等待」；云机取任务包跑）。

### node 往返：`offline` 会把显式选的 `node` 覆写掉

`offline` 写 `rollout_src=run` 是覆写，于是「显式选过 `node` 的课」一下离线再切回在线时那格已经
没了 ⇒ 静默降成 `rl.rollout_src`/`local`（开课路径没这个问题：弹窗每次重选）。
**修法**：切离线前把**当前生效的非 run 源**记进 `console-state.courseRolloutSrc`（只记 `node`/`auto`——
`local` 是缺省，记了是噪声），切回在线时取回并回执「rollout 位置恢复为 node」。

### 第三源：漂移徽标现在覆盖 `rl-config` 那一格

`modeDriftOf` 原来只比「控制台意图 vs hub 事实」。用户报障的现场是**第三个源**没跟上：
hub 与意图都回到在线，而配置里还是 `run` ⇒ 下一段照样派 `kind=run`。

* 取数：`stateView.courseRolloutSrc`（逐课 `resolveRolloutSrc(cfg, c)`，纯函数 over 内存 cfg、零 IO）
  —— `modes.rolloutSrc` 只有**查看课程**一个，而矩阵是逐行全课表，非当前课程的行需要自己那一格。
* 渲染：`modeDrift.configRun`（仅当 `intent === 'online'` 且配置是 `run`）⇒ 行上多一个
  「配置仍是离线（云机接手）」徽标，与「意图未生效」各说各的（不混成一个）。无意图 / 旧视图 ⇒ `null`，**不编**。

### 验证

* `tests/course-mode.test.ts`：切离线落两键 / 切在线两键都不在 / **node 往返回到 node** / `local` 不留痕 /
hub 不可达时配置照样落 / 文案含「本机不跑这门课」「不需要 bun」「轮边界生效」；
* 逆测试：`pushCourseMode` 与 `restoreCourseModes` **一个字都不写** rl-config（防 F9 复发）；
* 跨语言钉子：`nn-training/tests/worker/test_run_segment.py` 钉「控制台写的两键 ↔ `_rollout_source`/`_run_segment_iters`」；
* 既有源码断言跟着写面搬家（`tests/train-mode-offline.test.ts`、`tests/rollout-src-launch-option.test.ts`）。

---
## §14 离线课三处状态各说各话：hub 事实 vs 控制台意图 + 0 回传不说「回传中」（2026-09-23）

用户 2026-09-23 报障（新开三个离线课 `x20-demo-mix` / `x20-firstkill` / `x20-terminal`，
**三个都还没被云机取走**）：总览里两个「回传中」一个「等回传」；课程区 `demo-mix` 显示
「在训」而另两个「离线（只收回传）」；操作列混着「恢复中」/「切离线」；`demo-mix` 还显示
「等远端回传，队列 1 在飞 0」且有「切离线」却**没有**「导出任务包」。

### 根因：三处独立，但都源于「同一个事实有两个源，而只有一个源在说话」

| # | 现象 | 机制 |
|---|---|---|
| ① | 课程区 `demo-mix`「在训」/另两个「离线」 | **hub 那份 mode 才是矩阵的事实源**（`overview.rows[].offline`）。三处意图（`rl-config` 的 `rollout_src=run`、`console-state.courseModes`、`training-enabled.txt`）都是 offline，但 hub 里 `demo-mix` 是 `online` ⇒ 它走本地 13 步词（`等远端回传` + 「在训」），另两个走离线段 |
| ② | 顶栏两个「回传中」 | pill 的离线口径只有**一个 bit**（`offline: Set<string>` = hub 说不说它离线）。「回传中」是一个**进度断言**，而 hub 侧离线段进度表（`/admin/offline`）是空的 ⇒ 旧口径把「云机还没取走包」说成「回传中」 |
| ③ | 操作列「切离线」vs「恢复在线」 | 与 ① 同步（同一个 `overview.offline` 决定按钮文案）——**不是**第二个开关 |
| ③b | 「恢复中」 | 它是 `pauseBadge`（暂停意图 vs 训练进程实际回执的**待生效**徽标），与「切离线/恢复在线」是两个不同元素，不在同一列打架 |

①背后的真凶（hub 日志实锤）：hub 刚重启时 `courses=[]`，而控制台的「意图回灌」跑在
**第一次顺带扫描之前** ⇒ 九条 `POST /admin/courses` 全 400；三个离线课各自靠「开课时的
有界重试（3×2s）」去赌发现时机，**恰有一门输掉**（最后一次重试与发现同一秒）⇒ 该课静默留在
`online`，而面板一路显示「在训 / 切离线」（操作员以为自己开的是离线课）。

### 修法（四处，两层各治一半）

1. **hub 侧**（`hub/server.py`）：`POST /admin/courses` 在「课不在表里」时**按需真扫一次**
   （`discover(force=True)` 跳 2s 间隔闸）再试；模式非法**不**扫盘（直接 400）。全文 →
   `docs/nn/remote-transport.md §36`。
2. **控制台回灌**（`server/actions/course-mode.ts`）：`restoreCourseModes` 每课**有界重试**
   （3×2s），但**只对「hub 还不认识这门课」这一类错误**重试 —— hub 连不上重试没有意义，
   而回灌挂在 `start` 的返回路径上，白等 N×2s 只会让「起 hub」变慢。
3. **矩阵把两个源摆在一起**（`view/course-matrix.ts::modeDriftOf` + `CourseMatrix.tsx`）：
   新事实 `stateView.courseModeIntents`（控制台那份**意图**，权威）与 `overview`（hub 事实）
   比对 → 行上出「意图未生效」徽标，悬停写清「意图是 X、hub 现在当 Y」与两条恢复路径
   （点该行开关再推一次 / 点「hubServer」回灌全部）。`null` = 无从判断（没有意图 / hub 不认识
   它 / hub 不可达）—— **不把「不知道」画成「没问题」**，那正是这一类事故的成因。
4. **pill 的离线口径升级**（`view/loop-queue.ts::coursePills`）：入参由「离线课名集」改为整个
   hub 总览视图（`offline` + `offlineRounds` + `hubSeen`）⇒ 三态：

   | 判据 | 状态 | tone |
   |---|---|---|
   | 意图 ≠ hub 事实（两个源都读到） | **意图未生效** | y |
   | hub 离线 ∧ 已回传 > 0 | **回传中** | g |
   | hub 离线 ∧ **0 回传** | **等云机** | y |

   优先级仍在确定性事实（已暂停 / 已收官 / 已中止 / 待进程）之后，再之后才是本地「在等什么」四态。

### 「导出任务包」与「下载」的区别（用户同日提问）

* **导出任务包** = *生成* `<课>.zip`：只读快照（不与训练的 per-course 锁抢），随时可导，页面每 5s
  轮询 `taskBundleInfo`；**离线开课时会自动跑一次**，且先把旧包挪进 `tmp/<课>/stale-packs/`
  （代码可能已变）⇒ 导出完成前 hub 的 `/offline/task-pack` 404，云机会一直等新包（预期行为）。
* **下载** = *取走*已生成的那一份（浏览器直连 `/api/taskBundle?course=`，带 attachment 文件名）
  → 手工上传 Colab / Kaggle。包不存在时显示的是**「未导出」**，不是灰按钮。

### ★ 同日修订（用户指令）：「下载」链接删掉，导出键兼取回；导入改真按键

用户反馈原话：「歧义太大！去掉「下载」链接，点击导出按键就是下载已经生成的任务包；导入也要改成
按键形式，文本设为「导入训练结果」；「恢复在线」按键，文本改为「切换成在线」」。

上一条把两者分开讲，正是因为它们是**两个源上的两件事**（生成 = 控制台后台一次性快照；
取回 = 浏览器导航到 `/api/taskBundle`）；但从操作员看，它们是**同一个意图**——「我要拿到这个包」。
两个控件把动作挂在一个他看不见的内部状态上：包未生成时「下载」**不在页面上**（只剩一句「未导出」），
「点了导出却没反应」于是成了最常见的误判。

* **现在只有一个键**，**点一下的结局恒定 = 拿到包**：已有包 ⇒ 直接下载；尚未生成 ⇒ 先起导出，
  轮询（复用那条 5s `taskBundleInfo`，不另起通道）看到包出现后**自动下载**。
* **导入改真按键**（`导入训练结果`）：旧形状是 `<label>` 包隐藏 `<input type=file>`——看着像键、
  语义不是键（键盘/SR 读出来是文件控件），而「导入产物」也没说清导入的是**云机跑出来的训练结果**
  （权重/opt/指标），不是一份配置。
* **「恢复在线」→「切换成在线」**（课程矩阵 hub 侧开关）：原词与**暂停**那个开关的「恢复」撞车
  （两个开关并列在同一列，且都叫「恢复」），改成与「切离线」成对的叫法。
* **任务包键的可见性放宽**（用户指令）：「导出任务包 / 导入训练结果」原判据只看 **hub 事实**
  （`ov.offline`）——那形成死锁：离线课**需要包**才能上云跑，而键却要等 hub 先接受离线模式才
  出现；回灌失配时（hub 仍当它在线，见 `modeDrift`）那个键正好不见了——**最需要它的一刻**。
  现判据 = `hub 标离线 ∨ 意图离线`（纯函数层新字段 `CourseMatrixRow.bundleOps`；两个源都离线时
  仍只有一个键，明确在线的课不给）。
* 门禁：dashboard `1121 passed / 0 fail`（新增：导出键无 `<a>`/`/api/taskBundle?` 链接、导入是真
  `<button>` 且文案、SSR 显「未导出」、任务包键只给离线课、`bundleOps` 五态（含失配时给、
  明确在线不给）、漂移徽标上屏/不上屏、hub 开关新文案）。

### 门禁

`dashboard`：`bun run typecheck` + `bun run test` **1112 passed / 0 fail**（新增：pill 的「等云机」
与「意图未生效」两例、`modeDriftOf` 四例、「有界重试只对该类错误 + 连不上不重试」两例）。

---

## §13 云腿 eval 在表上看不见：读方只认 `eval_summary`，而两腿都没并它（2026-09-23）

> 全文（根因 / 修法 / 单调规则 / 为什么不在读方合成）在
> `docs/nn/remote-transport.md §35`——控制台侧只记这条链的读方事实。

用户实测：`x20-demo-mix` 云腿 **it50–110、每 5 轮 400 局、`node=cloud`** 的读数全在
`tmp/<课>/eval_log.jsonl` 里（`wver` 逐轮不同、轨迹连贯），控制台**一栏不显示**。

根因不在读方（读方没错），在写方：数据是**逐局行在、summary 行缺**，而本文件涉及的四个读方
全部**只建 summary 条目**：

| 读方 | 位置 | 建条目的条件 |
|---|---|---|
| 指标表 eval 列 / 配对基准 / 衍生列（`avgTicks` 等） | `server/iters.ts::readEvalSummaries` | `event === 'eval_summary'` |
| eval 逐局弹窗 | `iters.ts::readEvalGames` | 先按 summary 找最大 iter |
| 开课回执「起点-基线对照」 | `stack/kickstart-receipt.ts` | 同 |
| 门判据趋势（python 侧） | `biz/gate_check.py::read_trend_rows` | 同 |

⇒ 修在写方（回传/导入合并时把 summary 一并并进去，单调规则），**读方一字未动**。

> ★2026-10-06：云机（`nodes` 含 `"cloud"`）写的 `time` 是 **UTC 钟**（同表读方原样透传，会差一个时区、
> 时间列逆序）——现由读侧统一转本机：`iters.ts::evalStampLocal`（summary 看 `nodes`；逐局行看自带 `node`），
> 无 `nodes` 的老行 / 非该格式的串原样透传。详见 `DECISIONS.md §2026-10-06-goalnn-eval-cloud-time-utc`。

---
## §12 两腿同字段收口：`demo_bc`/`kickstart` 进搬运表 + 逐局画像改取**单局 manifest**（2026-09-23）

承 §10。两个都是「同一张表两条腿不可比」的缺口，都在**数据源**上，不是显示层。

### ① 搬运表漏了 `agg.kickstart` / `agg.demo_bc`（用户发现「demo_bc 全缺」）

产物行的 `agg` 里**一直有**这两个键（`remote/worker.py` 的 `result.agg`），只是
`remote/artifacts.LEDGER_FIELDS` 没收 ⇒ 回传/导入腿的 `iteration` 行永远看不到 demo 与
缰绳遥测，而本机腿（`worker/events.write_iteration`）逐轮都写。**不是没跑，是记丢了。**
修法一行两键；口径不变：`_dig` 给 None 就不写（旧包无此键 → 留空），真 0 照写。

### ② 「耗时/击杀/残血/道具」四列的逐局画像取错了源（**四列永远空**的真因）

链路上游：`readRoundActuals`（`iters.ts`）优先读 `<traj>/it<N>/per-game.json`，而那个文件由落地方
按 `row.perGame` 写。实测 `x20-demo-mix` 的 `remote-jobs/offline/a477f…/it-124/row.json`：

```
report = {games, shards, winRate, totalSamples, totalTicks, elapsedSec,
          outcomes, dimMeans, scoreStats}        ← 没有 perGame
find tmp -name per-game.json → 0 个
```

根因：`iter_rollout` 当时喂给 `compact_per_game` 的是 `collect_reports` = 每局的
**`_rl_report.json`（批次摘要）**——它的 `stage`/`seed` 是**复数数组** `stages`/`seeds`、
没有 `kills` 这些单局字段 ⇒ `compact_per_game` 的「无 (stage,seed) 就丢」把**每一行**都丢掉
⇒ `perGame` 恒 `[]` ⇒ 落地方不写 `per-game.json` ⇒ 四列**从没进过回传体**。

修法：新增 `iter_rollout.collect_shard_manifests(shard_dirs)`，逐局画像改从 **shard 目录的单局
`manifest.json`** 生成——那是唯一带齐那套字段、且与读方/本机腿（读方按 manifest 扫描）**同名同形**
的来源（无需翻译层）。`scan_shard_dirs` 已保证每个 shard 目录都有它；真缺了只少一局读数并计数。
轮末日志加 `…s｜逐局画像 N/M 行`（0 行时响亮提示）。

**留白**：已落地的旧轮（如 it-048…124）`row.json` 里根本没有 `perGame` ⇒ 这四列对它们**仍然空**
（刻意不写 0：缺数据与真零不是一回事）；重打包后的新轮才有。

**验证**：`test_deliver_zip`（两键搬进 + 缺键不留 0）、`test_remote_iter`（单局 manifest 收得下、
四列原始字段齐、批次摘要的反例、缺/坏 manifest 只少一局）、dashboard `server-iters-round-actuals`
（读方聚合）。提交 `7130f880`。

---
## §10 回传腿也点亮控制台（同步写 per-game.json + 课程账本行）（2026-09-22）

用户之问（2026-09-22）：「**如果是云机通过网络请求回传，会算这些数据回显吗？**」——
之前**不会**，而且这件事最刺眼的地方是**两条腿的观测面不一致**：人工导入能修（`docs/nn/remote-transport.md` §27④），
实时回传不能。

### 缺口的确切形状

回传（`POST /offline/artifact`）此前只做三件事：落 `offline/<run>/it-NNN/{weights,opt,row}.json`、
往**本课程**账本追一条 `offline_artifact` 事件、回 200。而控制台那张表只读 `iteration` 事件
（`state-view.ts` → `iters.readIterMetrics`），「耗时/击杀/残血/道具」四列更是**逐局**聚合的
（`readRoundActuals`）——单局 manifest 只在跑它的那台机器上，云机轮末 `prune` 就删了 ⇒
**权重在岸、末轮能评，但表一行不显、四列恒空**。

### 修法：两条腿共用同一张翻译表 + 同一个落点

* `remote/artifacts.ledger_row_from_metrics(row, run_id=…, source=…)`（新增，唯一翻译实现）：
  产物账本行 → 课程账本 `iteration` 事件。`run_id` = 哪条腿/哪个包，`source` = 谁搬的
  （`deliver_import` / `offline_backfeed`）——复盘时一眼分辨曲线从哪来。搬不到的字段**留空**
  （写 0 会被读成「真的零击杀」）。
* `remote/artifacts.metrics_row` 增补（additive，~17 float/轮）：`report.dimMeans` /
  `report.scoreStats`（kills/accuracy/loot 与 score 列的来源）+ `report.perGame`
  （`worker/reports.compact_per_game`，~200B/局）。**不落课程账本**（否则每轮 +65KB），
  由落地方写成 `it<N>/per-game.json`。
* 落地方两处：`remote/deliver_zip.write_per_game_files`（导入）+ `hub_server::_land_round_metrics`
  （实时回传）。**幂等**：账户行同 `it` 已存在就不写；`duplicate` 投递根本走不到（只在接新时写）
  ⇒ 同一轮不会出现两行（读方按 it 画曲线，两行=曲线打结）。
* 读方 `dashboard/src/server/iters.ts`：`readRoundActuals` = **`it<N>/per-game.json` 优先**，
  缺席才回落到 `manifest.json` 目录扫描；两路喂同一个 `aggregateActuals`。
  `ACTUALS_SCHEMA_V` 3→4（旧缓存里的 manifest 值不得压住新落盘的画像文件）。

### 验证

* python：`tests/hub/test_multi_course_hub.py::test_offline_backfeed_moves_the_console_table`
  （回传一轮 ⇒ `it3/per-game.json` 逐字节等于 `row.perGame`、账本恰一行 `iteration`、
  字段搬运 `winRate/samples/expectedGames/ticks/rollout_sec/ppo_sec/kl/dim_means/score_mean`、
  重复投递仍是 `duplicate` 且不写第二行）；`tests/remote/test_deliver_zip.py` 同规（来源标记键从
  `import_run_id` 改为共享表的 `run_id`+`source`）。
* dashboard：`tests/server-iters-round-actuals.test.ts` 5 例（只有 per-game.json 也能算四列 /
  (stage,seed) 取样本多者 / 缺席回落 manifest / 坏 JSON 与非法行跳过 / `readIterMetrics` 行带
  `actuals`）。
* 门禁：`nn-python-gate` **2129 passed** 绿、根 `bun run check` 绿、dashboard
  `typecheck+test` **1108 passed** 绿。

### 留白（不假装完整）

**已经打出来的旧包**（如 19:27 那份 `deliver-x20-demo-mix.zip`）里没有 `dimMeans`/`scoreStats`/
`perGame` ⇒ 那份包的四列与 kills/accuracy/loot/score 仍是空（刻意不编数字）；**新打的包**
（点「训练」重打包之后的每一轮）才会带上。回传腿同理：只有**新代码**跑出来的轮才有 `perGame`。

---

## §9 控制台：开课回执的「起点-基线对照行」（accident.plan §5.3，2026-09-21）

**要治的那件事**：C 双臂从收敛权重（it175）以 `kk(1)=1` 满额缰绳复活，it1 kl=0.90、锚主导
更新连烧 30 轮；两臂 ×12h 只换来「无结论」。开课前**盘上就已经有**的那个事实——「本腿恢复的
权重已经贴着课程 bc 权重那一档（甚至更低），还要拿满额锚去拉」——当时没人被告知：训练侧第五轮
已把这一行打进 `out.log`，但操作员的动作是「夜里点开课就走」。本轮回执把它摆在开课那一下。

**落地**（控制台侧，`dashboard/`）：新模块 `stack/kickstart-receipt.ts`（纯函数组装 + 轻量账本
读）→ `server/actions/course-lifecycle.ts::openCourse` 的 `detail`。读数与阈值全与执行面同源：
基线 = `tmp/<课>/eval_log.jsonl` 文件序末条 it0 行的 winRate（同 `kickstart_burn.baseline_reading`），
起点 = 末条 it>0 行；噪声带/点数走**课程文件**的 `kickstart_burn` 块（同
`kickstart_burn.burn_overrides`；rl-config 回落 2026-10-02 第二刀已删）。★ 两支：起点低于基线 > 噪声带（熔断从第一个点起算）/
起点在噪声带内且 kk ≥ 0.5（满额锚先把它拉回去，C 事故的那种配置）。

**lesson**：
- **镜像常量必须对着 python 源码核对**（单测在 python 源码树里**搜定义**取字面量——不写死
  文件路径：S4 第十九刀实测，写死 `loop_core.py` 的那版在常量搬到 `trainer/loop_lifecycle.py` 后就静默
  空转了）：TS 侧抄一份阈值是不可避免的（控制台不能 import python），但抄完不设闸 = 两处判据
  各自安好、对不上号（与 §2/A 的 course_fp/corpus_fp 同一个病的预防）。
- **同一份账本两个读法要当面对账**：控制台的 `readEvalSummaries` 全量 parse（视图构建用），
  回执读法按 `"eval_summary"` 子串预滤（18MB 账本、开课那一下）——单测钉「两者同数」，
  免得快的那份悄悄漂成另一种口径。
- 真盘实测：x20-clutch 差 -6.0pp（起点已低于基线）、x20-steady +2.0pp、x20-clutch-null -3.8pp
  ——三门全是「配 kk=1 会先变差」的配置，回执现在会当场喊。

**门禁**：`cd dashboard && bun run typecheck && bun run test` = **991 pass**（新增
`tests/kickstart-receipt.test.ts` 23 + `course-lifecycle.test.ts` 集成 1）；根 `bun run check` 绿。

---

## §8 本机伪 GPU 节点退出控制台：只剩冒烟预演自起自停（2026-09-19）

**一句话**：`workerServe`（`remote_worker_serve`）不再是被受管组件——没有卡片、没有账本键、
没有日志页入口、没有端口兜底清场、没有「回落本机」的 push 预设；它此后只是 trainingLoop
冒烟预演的一次性配角（`stack/push.ts` 起，跑完/失败即杀）。

用户口径：「workerServe 伪节点直接从 dashboard 去掉，**它只是用于 trainingloop 冒烟测试**，
用户只关心冒烟是否通过，不会手动去开启/停止伪节点。」

### 为什么这不是「换个轴」而是「退出去」

R3-6 曾把它的收敛列为「节点轴」(否决④) 的延后项。但它的语义轴其实是**冒烟预演的临时件**：
生命周期 20s、一次预演一份、与任何 GPU 身份无关。给它造节点轴账本 = 给一个不该常驻的东西
一个常驻身份（而它常驻的唯一后果是把「服务面 · 单例」卡行多塞一个用户不想要的开关）。

### 删了什么（受管面，逐处）

| 处 | 内容 |
|---|---|
| `core/types.ts` | `Component` 键、`Registry.workerServes`、`LegacyFlatRegistry` 项 |
| `core/registry.ts` | `COURSE_COMPONENTS`/`PLURAL`/迁移名单里的 `workerServe`（旧 `workerServes` 表已无读者） |
| `stack/specs.ts` | `WORKER_SERVE_ENTRY` + `workerServeSpec`（ProcSpec 整个删掉） |
| `server/actions/start.ts` | `case 'workerServe'`（含幂等/端口兜底/登记） |
| `server/actions/stop.ts` | 端口映射表里的 push 端口项 |
| `server/actions/smoke.ts` | 冒烟分支 |
| `server/actions/restart.ts` | `restartSpecFor` 分支 |
| `server/actions/labels.ts` · `server/api/component-meta.ts`（`ALL_COMPONENTS`/日志/健康端口）· `server/api/logs.ts`（`LOG_NAME_MATCH`） | 展示与解析面 |
| `web/view/component-groups.ts` | `NODE_FACE_COMPONENTS` 例外名单删除（它存在的唯一理由就是这个键）；`ComponentFamilyId` 回两族 |
| `web/app/panels/LogNavCard.tsx` | 不再 filter（受管组件全集 = 日志页入口全集） |

### 删了什么（能力面）：「一键本机 push」

`applyLocalPushNodeConfig` / `localPushUrl` / `configurePushEndpoint` 的 `allowLocal` opt-in /
`findHealthyGpuPushNode` 的 `includeLocal` / `PushTarget.viaLocalWorker` / `preset.ts` 的
`['selfNode','workerServe','trainingLoop']` 顺序分支。理由：执行面解析在 2026-09-15 就把
「缺 gpu_push → 自动回落本机」改成了**响亮报错**（回落会把「云机连不上」伪装成「训练正常」），
剩下的 opt-in 只服务单测；而伪节点不再是受管组件之后，这条路径唯一的效果就是**把课程 push
目标指向一条没人服务的本机地址**——留着即静默失败通道。`preset.ts` 也从此**到不了** `local`
来源（类型上只剩 manual/config 两档）。

### 保留了什么（读面识别 + 冒烟）

- `NodeConf.local_push` 标记与 `pushTargetFromConfig` 的 `kind: 'local'`：历史配置里残留的本机
  条目与指它的 `courses.<课>.push_node_url` 必须**看得见**（看得见的坏过静默的）；复用扫描
  一律排除它（没有 opt-in 了）。
- 冒烟预习侧 `stack/push.ts`：直接 `spawnBg`（不再造 ProcSpec），仍按课程取槽位 push 端口与
  per-course work 目录（**双课同冒**不得互踩），20s 未就绪则**先杀掉自己起的进程**再抛错
  （旧版对 spawn 后的 `launchSpec` 失败没有兜底，会留一个没人认领的孤儿）。
- 训练侧只改一句引导日志：`remote/worker_server.py` 的 `CodeChangedError` 指引从「重起
  workerServe」改成「重跑 `remote_worker_serve`」。

### 回归（三把防回流尺子）

`tests/push-config.test.ts`：原「本机回落」describe 重写为「没有写入口，只有识别面」——
① **受管组件全集**（`ALL_COMPONENTS`/`COURSE_COMPONENTS`/`registryTriples`）里没有它；
② **启动面与 spec 面**（start/preset/smoke/specs 源码）里没有它，且 `preset.ts` 的 push 顺序
只剩 `['selfNode','trainingLoop']`；③ **冒烟侧确实自起自停**（`stack/push.ts` 里有
`remote_worker_serve` 与 `killPid`）。另：`server-api-logs`（组件日志映射改 5 个）·
`server-api-state-view`（快照 5 组件）· `single-hub-tunnel`（所有课程组件的槽都归 `''`）·
`training-multi-course`（伪节点仍按课程隔离端口/work，但不再是 spec）· `web-component-groups`
（全组件=卡行全集）· `web-components`（SSR 去掉节点面例外）· `training-port-reclaim`（`ownsResource`
只剩 hub/隧道）同步真值。

### 门禁

| 门 | 结果 |
|---|---|
| nn python gate（ruff + mypy + pytest xdist） | ✔ 全绿 |
| `cd dashboard && bun run typecheck` / `bun run test` | ✔ 干净 / **651 pass / 0 fail** |
| 三份 bundle（`bun dashboard/src/server/build.ts`） | ✔ all bundles ok |
| 根 `bun run check` | ✔ **1868（1864 pass / 4 skip / 0 fail）** |

记录：`DECISIONS.md §2026-09-19-goalnn-retire-local-fake-node` · plan §5.2 R3-7 · memory。

---

---

## §7 R3-3：组件卡分族（服务面单例角色 vs 课程面按课程）（2026-09-19）

**一句话**：六个受管组件不再排成一行——按**作用域**分成「服务面 · 单例」（selfNode / hub / 隧道，
与课程数量无关）与「课程面 · 按课程」（trainer / 本机 worker，对象 = 当前查看的那门课）。

### 之前错在哪

`<b>共享</b>` 一个布尔徽章 + 操作员记忆，是区分「全机一份 / 一个进程服务所有课程 / 按课键控」
的全部信息。两条真会发生的误读：① hub/隧道已单例（§2026-09-18），卡片却仍按「当前查看的课」
渲染 —— 有人会给这门课**再起一个 hub**（第二个实例抢同一端口）；② trainer 卡片看着像全局对象，
按下去起的却是**当前查看的那门课**（换课程 = 换对象，视觉上零提示）。

### 形状

```
服务面 · 单例   [selfNode 单例] [hubServer 共享] [cloudflared 共享]  │  课程面 · 按课程  [trainingLoop] [localWorker]
```

族标题带悬停说明（「与课程数量无关：一个进程服务所有并行课程（0 门课也在，100 门课也只有一份）」/
「卡片上的对象是当前查看的那门课」）。

### 四个决定

1. **作用域三态单点在 `core/registry.ts::componentScope(key)`**（`singleton` / `shared` / `course`，
   就是既有两张槽位表的另一个面），服务端算一次填进 `ComponentView.scope`（取代 `shared` 布尔）。
2. **族归属 = scope 的函数，视图层不写 key 名单**：名单一旦与槽位规则漂开，症状是某个组件从 UI 上
   **消失**（而它照样被启动、被监督、被冒烟）。族内顺序才是化妆（`ORDER`；未列出的落组尾**不丢**）。
3. **节点面例外声明成数据**（`NODE_FACE_COMPONENTS = ['workerServe']`）：`worker_server` 的语义轴是
   节点/GPU 身份（hub 的 push 派发与竞速也按节点算），渲染在节点行；不再用面板里一行 `filter` 静默
   过滤（读代码的人只看到一行 filter、不知所为何来）。`LogNavCard` 复用同一常量。
4. **`scope` 缺省/未知 ⇒ 按 `course` 渲染**（单侧保守，与调度器卡片的 `kind` 同一条规矩）：少一个
   徽章只是少信息；凭空空贴「共享」会让操作员以为「停它就是停全局」（实际只停本课）。
   徽章只标 scope 说不出来的那件事：共享 / 单例；按课程 **无徽章**（默认语义，每行再挂就是噪声）。

### 回归（两把尺子：全组件恰好归属一处 + 与 registry 对拍）

`tests/web-component-groups.test.ts`(11)：分族与族内顺序（乱序输入）/ 节点面例外是真组件 /
**每个 `ALL_COMPONENTS` 的 key 要么在卡片行要么在例外名单里**（新增组件忘了归档 ⇒ 红）/
**族归属只能是 `componentScope` 的函数**（两份判据不许漂）/ `scope` 缺省保守 / 未列出的 key 落组尾不丢 /
空组不渲染 / 不改动调用方数组（原地 sort 会让上游快照顺序随渲染变化）/ 徽章三态。
`tests/web-components.test.ts` 的分族 SSR 断言（两组标题 + `data-family` + 族内顺序 + 共享×2/单例×1 +
节点面组件不在卡行）。

### 踩到的坑（构建期，值得记）

客户端代码里写**未加引号的 `node:` 对象键**（`Record<ComponentFamilyId, …>` 里的那个 `node: []`）
会让三份 bundle 全红 —— `server/build.ts` 的禁词门禁把 `node:` 当「引入了 node 内置模块」。
修法：只给**会渲染成组**的两族留元数据（`FAMILY_META: Record<'service' | 'course', …>`），
`'node'` 只作为词汇存在；`component-groups.ts` 的 `ComponentFamilyId` 注释里写明了这条。

### 未做（明确记录）

账本键的**真正收敛**：`trainingLoop` / `localWorker` 仍是 per-course 键（控制台仍按课起
`trainer/run_rl.py --course`，尽管训练侧已有 `--serve` 单进程服务所有课程），`workerServe` 仍住 per-course 表
（轴却是节点）。那是启动面/监督面的改动（含 `TrainLaunchModal` 精简与旧条目换代接管）；本轮的分族
正是它的前置——换成共享槽后，进程面全在服务面、课程面只剩数据。

---

---

## §6 R3-4 控制台半：BC 课与 RL 课在同一张调度器卡片里并列（2026-09-19）

**一句话**：`LoopQueue`（训练调度器卡）不再被「当前查看的是不是 BC 课」门控，BC 行与 RL 行
**并列**展示；行上带课程种类，于是「在等哪个 GPU job 回传」这件事对两类课程都答得出来。

### 之前错在哪（不是「少个功能」）

`app.tsx` 里那张卡是 `stateView?.isBc ? null : (…<LoopQueue/>…)` —— 而 `isBc` 说的是
**当前查看的那一门课**。用「查看对象的属性」门控「跨课程列表」是范畴错误，后果很具体：
**选中一门 BC 课 ⇒ 整张调度器卡片从页面上消失**，于是 BC 课在调度器视图里根本不存在。
而 BC 课恰恰是最需要这张卡的那类（它的全部墙钟都在「等 GPU 回传」，而这句话只有这张卡说）。

### 三个决定

1. **行上带课程种类**（python `build_rows` 的 `kind` ← `loop_plan.course_kind`，判据 =
   `curricula/<课>.bc.jsonc` 是否存在，与控制台 `isBcCourse` 同源；视图层 `LoopCourseKind`）。
   不带种类 UI 只能猜，而猜错的方式很坏：把 BC 读成 RL 会得到一整排**看着像真的**零
   （门禁 verdict / KL / 连击那些字段在 BC 账本上永远不存在）。
2. **`kind` 缺省/未知一律按 `rl` 渲染**（保守方向是**单侧**的）：python 比控制台旧（还没这个
   字段）时，少一个徽标只是少信息；反过来凭空空贴 BC 标签，会对外宣称「一轮 = 一个任务」
   （而它其实有 13 步）——**假承诺比缺标签贵**。`'BC'` 这种大小写不符同样不认。
3. **文案按种类分叉**（`kindBadge` / `stepTitle` / `pendingTitle` 三个纯函数）：BC 行说
   「一轮 = 一个任务：采集语料 → 发布 job → 等 GPU 回传 → 落位归档」并点名指标在
   `bc_epoch`/`bc_eval` 事件里；RL 行保持「待办 N 步（顺序即依赖顺序）」与 13 步原样。
   BC 行的悬停里**不出现** verdict / KL / 门禁字眼（那些它没有）。

### 顺手改的展示面

`trainer/run_rl_cluster.py` 的人读表加了 `kind` 列；BC 行的 facts 行不再摆 `iterations=/last_verdict=`
那一排 RL 的零，改成「bc 课程（轮指针 itN）；指标看账本 bc_epoch / bc_eval 事件」。

### 回归

`tests/worker/test_loop_plan_bc_rows.py`(9，读面：种类 / 指针跟 `bc_round_completed` / 在飞来自
`job_pending` / 作废也是终局 / manifest 缺失不丢在飞 / 未知课程默认 `rl` / 两行共存 / 人读表带列)
· `dashboard/tests/web-app-loopqueue.test.ts`(+3【今 → `dashboard/tests/web-app-coursematrix.test.ts`——P2a 面板断言汇合处】：BC 行与 RL 行并列渲染且只有一行带 BC 徽标 /
两边悬停各说各的 / 卡片不再被 `isBc` 门控——用正则断言那个包裹形状不再存在)
· `dashboard/tests/server-api-loop-queue.test.ts`(+1：`kind` 的保守默认)。

### 踩到的坑

`build_rows` 里局部变量 `kind` 一度既是「等待种类」又是「课程种类」，赋值顺序决定了行里
那个 `kind` 到底是哪一个（症状：控制台把 BC 课标成 `ready`）。改成 `wait_kind` / `kind`
两个名字，并在视图解析器里同样改名（`parseLoopQueue` 里等待种类叫 `waitKind`）。

### 未做

BC 行的**暂停/恢复**能点（控制文件按课程名，与种类无关），但 BC 的指标面板仍是独立的；
真机「一个 serve 进程带 BC + RL」的实跑仍待做（与 R2e 同口径）。

---

---

## §5 R2c-3 余下：调度器进控制台（单例卡片 + 每课队列视图 + 在等什么）（2026-09-19）

R2a/R2b/R2c 把单进程调度器造出来了，但**没人看得见它**：`trainingLoop` 收敛为一个进程之后，
「某门课这一轮为什么还没走完」要翻 N 份日志 + 猜（`trainer/run_rl_cluster.py` 原本只给终端看）。
本节把它接进控制台——只读侧，不动训练行为。

### ① 数据源：走 python 只读入口，**不在 TS 重算判据**

`trainer/run_rl_cluster.py --json` 的输出就是控制台卡片的契约面（训练侧只读：不训练、不发布、不等待）。
判据（指针 → `RoundFacts` → `pending_tasks`）与 CLI 表逐字段同源；若在 TS 里照账本重写一遍，
就是第二份真相（R2b 否决 `loop-state.json` 的同一条理由）——两边会以不同速度演化。

- `dashboard/src/server/api/loop-queue.ts`：懒算 + **TTL 10s** + 单飞。TTL 比 hub 观测面的 5s 宽，
  因为事实变化的粒度是「一轮」（分钟级），而一次冷算要起一个 python（解释器冷启 + 扫 N 课账本/
  journal/shard 目录，亚秒级）。服务器启动时暖一次缓存，避免 SSR 首屏等子进程。
- `LoopQueueRunner` 是**可注入接缝**（与 `deliver_zip` 导入同惯例）：控制台这一半（argv 形状 /
  结果翻译 / TTL / 单飞 / 与在训事实合并）在 dashboard 用例里全测到，python 那一半由
  `nn-training/tests/trainer/test_loop_plan_waiting.py` 钉死——两边各测自己那一半，中间不再叠一层端到端。
- 读失败（解释器缺失 / 超时 / 输出不可解析 / 形状不符）**不抛**：视图带 `error` 上屏，UI 显因 + 空态。
  观测面坏掉不该把整页 `/api/state` 带崩（与 hub 总览 / 隧道 A/B 同口径）。

### ② 「在等什么」的判据留在 python（`loop_plan.waiting_state`）

控制台那一列不是 TS 从 facts 推的散文，而是 python 单点算出的 `(kind, text)`：

| kind | 何时 | 文案 |
|---|---|---|
| `inflight` | 有已发布未回传的 job（`commit_journal.inflight()`） | `等远端回传：ppo@37（jid=… via push）`；多条 → `等 N 个远端任务回传（…）` |
| `collect` | 本轮已落一部分局、配额未满（或未知） | `等采集落盘（120/150 局）` / `采集中：已落 78 局` |
| `idle` | 本轮无待办（账本已结算 / 未开训） | `本轮无待办（账本已结算 / 未开训）` |
| `ready` | 无外部等待 | `无外部等待，下一步 ppo` |

优先级 inflight > collect > idle > ready：**进程外的等待排第一**（结果在别的进程/机器上，
运维唯一能干预的那一类）。

★ **`games_planned` 的诚实性**：盘上今天**没有**任何地方记「本轮计划多少局」（只有 `biz/plan.py`
的课程计划知道）⇒ CLI 传 0 = 未知，此时 `collect` 只报已落局数、**不报分数**（绝不出现 `78/0`）。
真 supervisor 带上课程计划后会走到带分母的文案。这与 `already_done` 同一条规矩：算不出来的事实
不得当成完成，也不得编出分母。

### ③ 卡片：单例 + 两个事实源逐行合并

`dashboard/src/web/app/panels/LoopQueue.tsx`（RL 区，BC 课不出）——表头「调度器 · **单例** ·
在训 N/M · N 课等回传 · 排队等资源 X · 池占用」，每课一行：课程 / 在训-未在训 / it / 下一步 /
待办深度 / **在等什么**（四态各自一个色阶）。点行 = 切到查看该课（与总览卡同一条路径，LAN 只读
下也可用：只改本浏览器的查看目标）。

- **在训与否来自 registry**（`trainingLoop` 进程存活），不是 python 给的：盘上事实看不出「进程还在
  不在」。缺了它，一门停了的课会被读成「等外部」——所以未在训的行淡一档 + 悬停说明「这是盘上事实
  推出的队列状态」。
- 合并放在视图层（`withTraining` 纯函数）：python 说「卡在哪」，registry 说「有没有人在跑」。
- 与「并行课程总览」分工：总览回答 hub 侧「谁在派活 / 谁离线」，本卡回答训练侧「这一轮卡在哪一步」。

### 门禁

- nn python gate：**1446 passed / 3 skipped**（ruff + mypy 干净；+14 新例）
- dashboard：typecheck 绿、**567 passed**（+25：`server-api-loop-queue.test.ts` 13 / `web-app-loopqueue.test.ts` 12【今 → 视图 `dashboard/tests/web-loop-queue.test.ts` + 面板 `dashboard/tests/web-app-coursematrix.test.ts`】）、
  `bun dashboard/src/server/build.ts` 三份 bundle 通过
- 根 `bun run check` 绿、`bun run build` 绿

### 记录

`DECISIONS.md`（R2 条目新增「控制台接线」段，含「不得在 TS 重算判据」的防再犯条款）、
`plan/r2-loop-task-queue.md`（相位表）。**仍未做**：`checkpointCacheMb` 真机 RSS 实测表（R2c 上线
前置条件）、R2d 操作面（入队 / 暂停 / 单例 trainingLoop 卡片）、R2e e2e。

---

## §4 控制台 worker 登记入口 + 面板重组（P1 余下）：课程 select 解放 / 在训课程全高亮 / 并行总览（2026-09-18）

用户指令：控制台 worker 登记入口 UI + 面板重组。抉择与代价全文见
`DECISIONS.md §2026-09-18-goalnn-console-worker-register-and-overview · 全文 → 本文件 §11`，这里只记落地与实测。

**形状：登记是配置编辑器，总览是 hub 观测面的读方。**

- **worker 登记**（`/v1` 无关，纯 rl-config）：面板只 upsert `nodes[]` 里的 `gpu_push` 条目
  （hub 按 mtime 热重载），写完 best-effort `POST /admin/push-workers {action:"reload"}`；
  **ping 不通不拦登记**（云机没开机是常态），返回值如实分流 `ok:true`/`ok:false`。
  改 url 或删节点时把 `courses.<课>.push_node_url` 一并改写/清除——留着就变成「指向不存在
  的 URL」⇒ python 匹配 0 个节点后**静默回落 pull**。移除一个 rollout 节点（非 gpu_push）
  会被 409 拒（不把采集节点改写成 push worker）。
- **两列探活刻意分开**：面板直探 `{url}/ping`（此刻这台通不通）与 hub 周期探活结论
  （调度器认不认它在线的唯一判据）各占一列；两列不一致本身就是信号（面板通而 hub 判离线
  ⇒ hub 还没重载配置）。
- **课程 select 解锁**：旧锁定（§367，hub 运行中不许切课）的前提已被「单 hub 托管 N 份账本」
  推翻，多课程并行下它只会把查看/切换锁死。现在恒可切（含历史课程），只改「看哪门课」。
- **在训课程 = registry 里 `trainingLoop` 存活**（服务端 stamp `trainingCourses`）：课程 select
  里**每一门**在训课都带 🔥（不是只标第一门），查看的课之外的用「正在训练：…」标签提示。
- **并行总览**（新面板）：hub 行 = 应答基址 / 在派发课程数 / 活跃 worker 数 / 竞速 / 停机 /
  最近派发（轮转游标）；每课一行 = 在训 / 离线 / iter / 队列深度 / 在飞，点行即切查看。
  这一行回答「某门课为什么在饿着」的四种可能（不在 hub 课表 / 被标离线 / 有活但没空闲 worker /
  队列空），在日志里要靠猜。
- **每课 iter 只认账本里的 `iteration` 事件**（`training_log.jsonl` 是多写者文件：训练侧写
  iteration，hub 追加 job_completed/job_failed；把 `job_completed.it` 当轮次会读出还没跑完的那一轮）。
- **hub 基址不新增配置键**：按 registry 里活着的 hub 条目逐个试 `/admin/queue`，第一个应答者即
  观测源 ⇒ 单 hub 多课与每课一 hub 两种形状都读得对；都没有 → 「hub 无应答」，不编地址。
- **容错与预算**：观测面任何失败（无 hub / 401 / 坏 JSON / 账本不可读）→ null/空态，绝不把
  `/api/state` 带崩；总览与登记表**共用一次** hub 探测（5s TTL + 单飞），冷算里 hub 探测与
  worker 直探并行开跑（串行会到 3×超时）。

**落地**：`dashboard/src/web/view/course-overview.ts`、`src/stack/hub-admin.ts`、
`src/server/api/overview.ts`、`src/server/actions/workers.ts`、`src/web/app/panels/{CourseOverview,WorkerRegistry}.tsx`
（新）；`src/server/api/{route,state-view,index}.ts`、`src/server/actions/index.ts`、
`src/web/view/{index,console-types}.ts`、`src/web/app/app.tsx`、`src/web/theme.css`（改）。

**门禁**：dashboard typecheck / test **533 pass**（+41 例：overview 12 + 登记动作 16 + 面板 SSR 12
+ 课程 select/在训高亮改写 2 + 原有用例不变）/ lint 0 warning / build:ui 三份 bundle 均过；
根 `bun run check` 绿。

**两个实测踩点（都留了回归）**：
1. **`parseHubQueue` 的宽容解析不是装饰**：hub 是独立进程，可能比控制台新/旧一个版本——缺字段
   退化为 0/空比让整页 500 好得多；用例里专门断言「字段全缺 → 全零/缺省」。
2. **回环不可达地址会挂满直探超时**：测试里用 `http://127.0.0.1:1` 当「探过、不通」会让每条用例
   白等 1.5s（本环境对回环拒绝连接是 **DROP** 而非 RST）——改用「401 的假 worker_server」拿到
   即时确定结论，用例耗时从 9.2s 降到 0.3s。这条写进了测试注释，避免后人再踩。

**P1 余下**：① 单隧道——hub / cloudflared / trainingLoop 收敛为单例（现在仍 per-course 拉起），
随之把组件卡片拆成「单例角色」与「按课程」两种形状；② 多课程单 hub 的端到端 e2e
（训练侧 hubpush → hub → 真 worker_server + 假 PPO）。

---

## §3 控制台两条腿：导出任务包 / 导入产物即评估（2026-09-17）

**为什么记这一笔**：把 `docs/nn/remote-transport.md` §10–`docs/nn/remote-transport.md` §12 的离线能力**接到人手上**——之前「导出任务包 / 导回产物」
只有命令行，而这条链的每一步（导出前要不要先停训练、包对不对得上课程、评估跑哪一轮）
都是**容易做错且错了不报错**的地方。决策与否决见
`DECISIONS.md §2026-09-17-goalnn-console-task-bundle-exchange · 全文 → 本文件 §11`。

```
导出（课程 + 起点权重 + 代码快照 = 整段剩余）
  面板「导出任务包」→ POST /api/exportTaskBundle（回环门控之后）
    ├ 门① 训练在跑？（run_rl 锁的 PID 活着）→ 拒启，说明「包里的起点就是当前进度」
    ├ 门② 没有 tmp/<课>/weights.json → 拒启（包必须有起点）
    └ 起 `trainer/run_rl.py --course <课> --ppo remote --run-iters -1 --export-bundle <abs>`
         （detach，日志 logs/<课>/export-bundle.log；**不注册组件**——它是动作不是组件）
  面板按 2.5s 轮询产出文件 mtime（不猜进程）→ 出现即可「下载」（GET /api/taskBundle 流式）

导入（跑完的产物 + 自动按课程配置评估）
  面板选文件 → POST /api/deliverUpload（multipart，走 JSON 动作层之外）
    ├ TS 侧两门：文件名课程须与当前课程一致、≤512MB
    ├ 落 tmp/<课>/deliver-uploads/<ts>-<name>（留证，不覆盖历史）
    ├ python -m remote.deliver_zip --zip … --dest tmp/<课>/deliver --course <课>
    │    （三道门：zip-slip / 形状（拿错包要指明「这是任务包」）/ 课程对账；原子落地）
    └ 接着起 evalA（共享启动器与互斥键 eval:A）评**末轮**权重 → 读数回填指标表
         （手动连点多个 it 时串行排队，同 §2026-10-06-goalnn-evala-serial-queue）
```

**怎么用**：面板「任务包（离线交出去 / 收回来）」；导出 → 下载 `task-<课程>.zip` → Kaggle/Colab
上传跑完 → 把产物 zip 命名 `deliver-<课程>.zip` 选回去 → 自动评估。

**实测（本机可验的部分全跑了）**：
- 真导出一次（c6-chip，dashboard 的**同一 argv**）：`task-c6-chip.zip` **3.3 MB**，`it16 → it60`
  45 轮，包内 `code.zip` 237 文件 / `ts_code.zip` 343 文件，逐件 sha 进 `task.json`。
- 门禁：nn python gate **1187 passed**（新增 5+7）· dashboard typecheck + **485 passed / 0 fail**
  + 三份 bundle ok · 根 `bun run check` **1853 pass / 0 fail**。

**两个落地时抓到的真缺陷**（都有回归）：

1. **「导出互斥」最初是假的**：键在 HTTP 请求里 `add` 又立刻 `delete`（等于没锁）——第二次
   点击会起第二个 `run_rl` 去抢同一门课的锁。改成**子进程退出时释放**（轮询 pid；不用
   `busySince` 那套 5 分钟 TTL——导出合法地会跑过 5 分钟，TTL 会在中途解锁）。
2. **`--export-bundle` 被轮内 shard 门误杀**（**最贵的一个**）：导出既不发 job 也不训练，
   但 `_remote_ppo` 里那条「M3 上云轮 shard 集必须为空（否则双份采集）」的门照旧生效——
   拿任何**跑过一轮**的课导包（traj 下有历史残留 shard）都会 `SystemExit`，包产不出来。
   即「控制台上这个按钮对真课全程不可用」。修法：判定抽成纯函数 `_gate_round_shards`，
   `exporting` 时直接返回空集（`register=False` 是同一条思路：导出不参与发布语义），
   回归 `tests/trainer/test_export_shard_gate.py` 同时钉住「关掉 exporting，两条门照旧生效」。

**代理侧踩坑（与功能无关，但会再踩）**：python 一次性进程的 cwd **不是**你 `cd` 的目录
（trainer 内部会切），**手工验证时必须给绝对路径**；相对路径带 `..` 的写入在沙箱下还可能
被静默丢掉——第一次导出「日志说 4.1MB、盘上没有」就是我自己传了相对路径。

---

## §2 it0 基线评审修订：重试语义 + 账本双向隔离 + Hero NaN 行（2026-09-13 评审）

对 §1 的 staged 实现做评审后发现三处问题，本条为修复记录（评审 + 修复同一批完成）。

**问题与修法**

- **P1（鲁棒性）基线派发是「单次尝试 + 纯远端」**：原实现只在 `it == _start_it` 派一次且不传 `local_gate`——`EvalDispatcher` 无 gate 时不建权重快照、不启本地 worker（纯远端），若首派时刻节点瞬时全挂/权重 POST 全失败，只记日志跳过，进程内永不重试（docstring 的「失败重试轮」只有跨重启才成立）。改为**落账前每轮重试**：`baseline_summary_landed(traj_dir, wver16)`（eval_local）查 eval_log 是否已有**同 bc 指纹**的 `iter=0` summary，未落账则每轮 rollout 收官后重派，账本去重保证重试只补缺口；落账 wver 缓存于 `_baseline_landed_wver`（bc 换文件 → 新指纹 → 重派新基线）。同时复用当轮 `self._eval_gate`（与 A-eval 同一把门，`_join_eval` PPO 收官置位）——基线本地局与 A-eval 一样让位 PPO；快照文件按流分流（`_eval_frozen_weights-baseline.json`），基线与 A-eval 并发重试轮不互相覆写快照（覆写会让 A-eval 本地局读错权重）。summary 带 `dropped` 也算落账：缺口在控制台诚实显示「缺N」，不为填缺口无限重跑失败局。
- **P2（潜伏）账本互吞只防了单方向**：基线账本按 `iter==0` 隔离了「A-eval 行吞基线」，但 A-eval 账本仍无过滤——若 bc 与 it1 的 `args.out` 指纹偶同（手动拷贝 bc 为 `--out` 启动等路径），it1 中途崩溃重启后 A-eval 会被同 wver 的 it0 行整轮跳过。`eval_done_keys` 新增 `min_iter` 参数：A-eval 传 `min_iter=1`，把 int iter<1 的行挡在去重外；缺 `iter` 的旧行与同 wver 跨 iter 复用（零梯度轮 args.out 未变 → 下轮免重评）照旧保留。顺带发现 **B/C evalboard 行与 A-eval 同册同 `event:"eval"`**（batch_eval 写 `source:"B"/"C"`，畸形批的 iter 缺省还是 0）——基线账本额外排除带 `source` 字段的行，B/C 局不得被当成基线已评估。
- **P3（用户可见 UI）Hero 主表漏入 it0 合成行**：`MetricsTable.buildRows` 有 `iter>0` 守卫，但 Hero「最新 6 轮完整指标」是另一套渲染（`[...iters].sort(desc).slice(0,6)`），腿的前 ~5 轮 it0 必进前 6——合成行的 NaN 字段直接渲染成红色 "NaN%" 徽章、"NaN" 单元格（`fmtPct(NaN)` 只判 `typeof number`）。抽纯函数 `heroMainRows(iters)`（view.ts：过滤 iter>0、倒序、截 6）供 Hero 使用，测试三例钉死。
- **nit**：显式 `--start-it 0` 会与基线的 dist 键空间 `{runId}.0` 撞键（采集/A-eval 任务键 = `{runId}.{it}`）——`validate_args` 启动期拒绝 `<1`；Hero 配对裁判文案 `vs开腿itN` 在 baseIter=0 时改为 `vs bc基线`（it0 是训练前基准，不是开腿首轮）。

**验证**：`test_baseline_eval.py` 重写派发语义测试（落账前重试/在飞跳过/local_gate 复用钉死/落账停/bc 换文件重派）+ `eval_done_keys` 双向隔离（含 B/C source 行与缺 iter 旧行）+ `baseline_summary_landed` 直测 + `--start-it 0` 启动期拒绝；`console-paired.test.ts` 新增 `heroMainRows` 三例（it0 排除/截 6/端到端合成行进不了主表行集）。`bun run check` 绿（2028 pass）；nn-python-gate（ruff + mypy 145 文件 + pytest 全量）绿。

**遗留（未修，已评级）**：console `readEvalGameWins` 仍按 iter 合并 B/C 行（iter≥1 的既有口径，B/C 批恰与 A-eval 同 iter 时配对图混源）——影响面在 evalboard 触发路径，与基线无涉，留作后续单独处理。

---

---

## §1 it0 bc 权重基线评估：配对基准不再随 run 起点漂移（2026-09-12，用户指令）

**症状**：控制台的 in-loop eval 配对基准恒取 `eval_log.jsonl` 里**第一条** eval 行（`console/iters.ts` 的 `evalIters[0]`）。那条基准随 run 起点漂移：resume 时首条可能是 it50，于是 `vs开腿it50` 实际比的是中途两点，而不是「从起点学会了多少」。

**改法（纯增量，训练侧与 console 两侧）**

- **训练侧**（`trainer/loop_baseline.py::TrainingBaseline._maybe_dispatch_baseline_eval`；S4 第二十刀前
  住 `loop_core.py`）：在本 run **首次 rollout 收官后**（`it == _start_it`；全新腿 = it1）立刻用课程 `args.bc` 派一条 `iter=0` 的干净评估作恒定基线。守卫 `_baseline_eval_weights`：per-tick / 有课程 / `eval_games_per_stage>0` / `eval_every>0` / 有 enabled dist 节点（`nodes=[]` 纯本地路径本就不派 A-eval）/ bc 文件在盘；幂等（在飞跳过 + 跨重启按 `iter==0` 去重）；**失败自吞**（基线是观测设施，不得拖垮主线）。课程默认 `eval_every>1`（c6-bonus=5）⇒ 该轮本无 A-eval，**零重复计算**。
- **`eval_done_keys` 新增 `iter_filter`**（`biz/eval_local.py`）：it0 的已评估账本按 `iter==0` 隔离。必须如此——bc 与 it1 的 `args.out` 指纹**可能相同**（it1 就是 PPO 前的 bc 初始化权重），只按 wver 去重会让 it1 的 A-eval 把基线局吞成「已评估」，it0 行永远不落盘。`dispatch_eval_round/bg` 与 `EvalDispatcher` 加尾参 `baseline=False`；it0 用独立 `iter_id = {runId}.0`（与 A-eval 的 `{runId}.N` 在 agent 结果缓存里键空间隔离）。
- **门判据排除 it0**（`gate_check.read_trend_rows`）：`iter <= 0` 的 summary 不进趋势（用户定案：只当监控/配对基线）。否则会虚增 sustain 的「连续通过」计数、把 plateau 的上升趋势起点拉回 PPO 前。缺 `iter` 字段的旧行照旧保留（不过度收口）。
- **Console**（`console/iters.ts`）：配对基线改为「有 it0 取 0，否则退回首个 eval 轮」（老腿逐字节兼容）；`readIterMetrics` 在有 ≥1 条真实 iteration 行时合成一条 it0 行（只有 `evalData`，rollout 派生字段一律 `NaN` —— 趋势图的缺口约定，写 0 会在图上多画一个假零点）；`MetricsTable.buildRows` 跳过 `iter<=0` 的主行，只出 eval 子行（UI 标「基线」）。

**验证**：`tests/worker/test_baseline_eval.py`（新，6 例：iter 隔离 / 守卫逐条反证 / 只在 `_start_it` 派一次 / 失败不抛 / **端到端** baseline 派发把逐局行与 summary 都写成 `iter=0` 且预置同 wver 的 it1 行不吞它 / 幂等）+ `tests/console-paired.test.ts`（新增 3 例：it0 为开腿基准、无 it0 退回首个 eval 轮、合成行与老腿兼容）+ `test_gate_check.py` 的 `read_trend_rows` 过滤。门禁：nn-python-gate（ruff + mypy 145 文件 + pytest 全量）绿；`bun run check` / `bun run build` 绿。

**遗留**：`eval_every == 1` 的课程在 it1 既有 A-eval 又有 it0 基线（测的是同一套 PPO 前权重）⇒ 会多跑一遍语料（账本按 iter 隔离，it0 行仍落盘）；本腿 c6-bonus 为 `eval_every=5`，不受影响。

---

---


## §11 决策正文归档（搬自 `DECISIONS.md`，2026-09-23）

> 2026-09-23 把 `DECISIONS.md` 里这些条目的**正文全文**搬到这里（索引行与编号仍留在
> `DECISIONS.md` —— 编号永不重排）。锚点 = `### §<旧编号>`。

### §2026-09-11-goalnn-evalboard-idle-yield（2026-09-11，用户指令：evalboard 与训练 A-eval 解耦）

- **背景**：`eval now` 只 append pending 批；旧接线在 `rollout_phase` 里且仅当
  `not eval_on_round` 才 `maybe_dispatch_batch`——B/C 与 A-eval 轮绑定，训练停或
  恒 eval 轮时队列永假「已入队」。
- **备选与否决**：继续 A/B 轮次互斥 —— 否，两子系统不该耦合；console 起独立 worker
  进程 —— 否，与 train 池争节点且多一套生命周期；只放宽为「任意 rollout 轮都可领」
  —— 否，仍会在采集高峰抢集群。
- **决定**：① 从 `rollout_phase` 去掉 B/C 领批；② TrainingLoop 每轮 `_join_eval` 后
  开 idle 窗 `_evalboard_idle`（`window_event` 置位）领最早 pending 批；③ 下一轮
  rollout 前 `_evalboard_yield` 关窗 + 短 join，在途局停派新 seed、已结算不丢
  （`_reopen_for_resume` 把 partial 批回 pending，`_done_keys` 续跑）。
- **违反后果**：不改则 God/学生 B 批在 A-eval 主导的课程上永远 pending；抢跑会拖慢
  rollout 并放大尾延迟。

---

### §2026-09-13-eval-replay-export（2026-09-13，控制台「导出 replay」：in-loop eval 局的确定性重放导出）

- **决策**：训练控制台首页「最新 6 轮完整指标」行新增「导出 replay」——弹窗列出最新
  in-loop eval（= eval_summary 最大 iter，与指标表 eval 视图同口径）的全部逐局行
  （类型/击杀/承伤/杀/残血/道具/得分/耗时，表头排序 + 行勾选 + 全部/胜利/失败/超时/
  kills=N 批量选择），导出 = **按需确定性重放**：`biz/eval_replays_once.py` 以课程
  curricula（load_course+apply_course 单一事实来源）重建 difficulty/max_ticks/
  stageJson/lives/level，按 wver（sha256[:16]）解析冻结权重快照（it*/_eval_frozen_weights*
  → 活动权重 → weights/<course> 归档），并行调 `export-eval-game.ts --replay` 重放并录制
  输入 → canonical `.replay`（ReplayBrowser 可直接导入）+ manifest（含逐局 vs eval_log
  账本的 outcome/ticks/kills 确定性对账）→ 控制台 GET /api/evalReplayDownload 打 tar.gz。
  API：GET /api/evalGames、POST /api/evalReplays（loopback-only，busy 互斥同 evalA）、
  GET /api/evalReplayJob、GET /api/evalReplayDownload。
- **拒绝的替代方案**：评估时同步录制 replay 随局落盘（export-eval-game 常开录制）——
  每轮数百局 × 整局帧字节随 pack 传输/落盘，账本与传输面翻倍，且救不了历史 eval；
  TS 侧解析 curricula 重建课程参数——apply_course 的课程语义（自定义关/等级覆盖/
  param schedule）出现第二份实现，漂移即错局。
- **边界**：export-eval-game 的 `--replay` 为可选附加（recorder 被动采样，缺省路径
  行为逐字节不变），但该文件在 dist 哈希集内——变更后节点须随新 code 同步（常规流程）；
  权重归档被清理导致 wver 无匹配时 fail loud（错版本 replay 比没有更糟）；重放局与账本
  不一致（理论不该发生）在 manifest 里诚实标记，不静默；单次导出上限 400 局；
  replay 文件名 stage 段 = 原始 --stage id（自定义关 2000+ 非映射前 loadIndex）+1
  （buildReplayFilename 1-based 显示口径），python 映射时减回。
- **教训入册**：nn-training 内脚本目录 rl/ 会遮蔽 stdlib `queue`（trainer/dispatch_queue.py）——
  顶层 `from concurrent.futures import ...` 必须在移除 sys.path 脚本目录项之后
  （eval_replays_once.py 头部 scrub，实测循环 import 崩）。
- **同日注记（用户裁定）**：交付形态改为**逐文件**——不打 tar.gz；完成后每局一个
  .replay 写入用户指定目录（Chromium showDirectoryPicker，导出启动时先选目录、
  完成后逐文件写入；无该 API 的浏览器退化为逐文件浏览器下载）。服务端
  /api/evalReplayDownload(tar) 移除，改 GET /api/evalReplayFile（manifest.files
  白名单 + 文件名形态校验防穿越）。

---

### §2026-09-14-goalnn-dashboard-project（2026-09-14，用户指令：训练控制台独立为 `dashboard/` bun 项目；启动命令改 `bun run dashboard`）

- **决策**：`tools/training/**` **整棵**（core 领域模块 + console 网站 + ui 组件 + evalboard
  评估板 + `train.ts` python 启动器）搬到仓库根 `dashboard/`，成为一个**独立 bun 项目**
  ——自带 `package.json`（`start` / `launch` / `build:ui` / `typecheck` / `test` / `lint` /
  `format`）、`tsconfig.json`、`tests/`、`README.md`；20 个覆盖它的测试文件从根 `tests/`
  一并迁入 `dashboard/tests/`。根 `tools/training/` 目录**删除**，不再保留任何兼容壳。
  根 `package.json` 的启动脚本 `train` → **`dashboard`**（= `cd dashboard && bun run start`，
  仍听 :8900）。python 无头启动通道改为 `bun dashboard/src/launch/cli.ts --script <name>.py`
  （AGENTS §5.6 的 "never raw python" 语义不变，只是路径变）。
- **内部结构**（职责分层，调用方只 import 各目录 `index.ts` 桶，不直连内部文件）：
  `src/core/` 路径/日志/网络/进程/venv/账本/槽位等基础原语 · `src/stack/` 训练栈组件编排
  （specs/hub/courses/smoke/push）· `src/launch/` python 无头启动器 · `src/evalboard/`
  评估板领域（store/ladder/ingest/stats/…）· `src/server/` HTTP 与服务端逻辑
  （`api/` 17 模块 · `actions/` 11 模块 · `eval-board/` 6 模块 · iters/pool-history/
  exit-watchdog/build/server）· `src/web/` SSR + 浏览器 UI（`view/` 16 模块 · components ·
  app）。四个原巨型文件按职责拆开：`api.ts` 1913→17、`actions.ts` 973→11、
  `evalboard.ts` 1046→6、`ui/view.ts` 1513→16，单文件上限由 ~1900 行降到 444 行。
- **路径事实唯一来源**：`dashboard/src/core/paths.ts` 是全项目**唯一**用 `import.meta.dir`
  上溯推导路径的地方（`DASHBOARD_ROOT` / `REPO_ROOT` / `NN_TRAINING` / `LOG_DIR` /
  `BUNDLE_DIR` / `EVALBOARD_DATA_DIR` / `LADDER_CANON_PATH`）；其余模块一律 import 常量，
  绝不自算相对深度（搬迁时只有这一处会错，且一错即立刻暴露）。
- **跨项目读边界（唯一例外，写入即契约）**：`dashboard/` 只读消费 `src/` 的游戏契约
  （`config/stages`、`nn/arena-ladder`、`nn/config-stage`、`config/difficulty`、
  `config/combat`）与 `tools/agent/codehash-files`，用相对路径 import。**反向永远禁止**——
  `src/` 或游戏侧测试不得 import `dashboard/`（dashboard 是观测与控制面，不是游戏依赖）。
  这三四个契约是权威唯一源，复制进 dashboard 才是真错（漂移即错局/错门）。
- **拒绝的替代方案**：① 只搬 console/ui、core 留在 `tools/training/`（用户裁定的备选）——
  dashboard 仍靠相对路径反向 import 旧位置，"独立项目"是名义上的，且搬迁后两侧目录语义
  割裂（一半工具在 tools/、一半在 dashboard/）；② 保留 `tools/training/train.ts` 兼容壳
  转发到新路径——AGENTS 铁律「不留读兼容后门」的反面，双份入口必然漂移；③ 在
  `dashboard/` 里复制 `src/` 的游戏配置契约——单一事实源被复制，漂移即错关卡/错门禁。
- **边界与遗留**：根 `tsconfig.json` 的 `include` 增加 `dashboard`（`bun run check` 仍是一
  条总闸：tsc 覆盖 dashboard + 根 `bun test` 连带跑 `dashboard/tests/`，实测 2114 用例）
  **_（2026-09-14 同日反转：这三项是搬迁期过渡态，已被下一条追加取代）_**；
  `tools/test-silent.ts` 的兜底全量遍历目录表补 `dashboard`；`.gitignore` 的
  `console/.build/` 与 evalboard 数据根改指 `dashboard/`。**历史记录类文档不改**：
  `docs/*.progress.md` 与 `plan/*.md` 记的是当时的事实，改写等于伪造历史；权威手册
  （`AGENTS.md`、`docs/agents.details.md`）与可直接复制执行的操作文档
  （`docs/goal-nn-*.md`、`nn-training/README.md`、python docstring）已全部改到新路径。

- **追加（2026-09-14，同日，用户指令：「给 `dashboard/` 做自己的 `bun install`，让它的依赖
  不再依赖仓库根的 `node_modules`」）—— 依赖与门禁彻底切断**（上一条 bullet 中三项过渡态声明
  至此全部反转）：
  - ① **依赖**：dashboard 自带 `node_modules/` + **入库**的 `bun.lock`（`.gitignore` 给
    `!dashboard/bun.lock` 开例外，与 `!nn-training/uv.lock` 同一逻辑：`*.lock` 本意是运行时
    PID 锁文件）；根 `package.json` 删除只有 dashboard 用的 `preact` /
    `preact-render-to-string`（根游戏代码零 `preact`、零 `.tsx`，32 个 `.tsx` 全在 dashboard/）。
    **`bun install` 只更新 lockfile、不删已装目录** —— 陈旧目录仍可被解析，等于留后门，
    必须 `rm -rf node_modules/{preact,preact-render-to-string}` 才真切断。
  - ② **门禁边界**：根 `tsconfig.json` 的 `include` 移除 `dashboard`；根套件改用
    `bun test --parallel --timeout=50000 --path-ignore-patterns='dashboard/**'`。教训：**位置参数
    是子串过滤**，`bun test tests` 会把 `dashboard/tests/` 一并跑掉（实测 194 文件）——
    排除目录只能靠 `--path-ignore-patterns`。`tools/test-silent.ts` 的 `SKIP_RE` 加 `dashboard`
    （并删掉兜底遍历表里的 `dashboard`），另加一条分支：**改动全在 `dashboard/` 下 ⇒ 不
    fallback 全量**（否则只改 dashboard 的提交会白烧一整轮根套件，撞上 spawn 真实 CLI 的慢测试）。
  - ③ **门禁不降级**：pre-commit 新增 **dashboard 门禁块** —— staged 含 `dashboard/` 时跑
    `cd dashboard && bun run typecheck` + `bun run test`；tsc 报错前缀 `dashboard/` 后与 staged
    求交（dashboard 内 tsc 输出的是相对它自己的路径，漏了前缀归因永远为空 → 红会被当「他人
    未暂存改动」放行），`--selftest` 已加该归因断言；逃生口 `SKIP_DASHBOARD_GATE=1`。
    没有这一块，「把 dashboard 切出根门禁」会静默退化成「没人跑 dashboard 门禁」。
  - ④ **验证（双向硬证据）**：dashboard `tsc` 干净 + **306 pass / 0 fail**（20 文件）；根
    `check` **1807 pass / 4 skip / 0 fail**（174 文件，日志零 `dashboard/tests/`）；
    忽略前后的 A/B 差值 = **306 用例 / 20 文件**，与 dashboard 独立套件完全一致（排除精确，
    无过杀）；146 个 dashboard 源文件用 `Bun.Transpiler.scan()` 取裸包名逐一解析 **零泄漏**；
    根解析 `preact` 失败而 dashboard 正常（供给关系已反转）。4 个 skip 是环境型
    （`it.skipIf(files.length === 0)`，沙箱 `replays/` 无生成物），非覆盖丢失。
  - **拒绝的替代方案**：只做 `bun install` 不做切断（根仍留 `preact`、根 check 继续覆盖
    dashboard）——两份依赖重叠，dashboard 文件仍能从根 `node_modules` 回退解析，「独立项目」
    是名义上的；以及「切断但不加 pre-commit 门禁块」——hook 更简单统一，但代价是 dashboard
    改动提交时不再被任何自动门禁覆盖（静默降级），用户选择不承担。
  - **仍然保留的耦合（设计，非缺陷）**：dashboard 与根之间仍有**源码级**相对 import
    （`src/config/*`、`tools/agent/*`、`tools/eval/mcnemar`、`tools/sim/pack-container`）——
    观测面只读消费游戏契约，权威唯一源在根，复制进 dashboard 才是真错。切断的只有包依赖方向。

---

### §2026-09-17-goalnn-console-task-bundle-exchange（2026-09-17，控制台「导出任务包 / 导入产物即评估」；控制台不重造包格式）

- **背景**：用户 2026-09-17 需求——dashboard 支持导出 `task-<课程>.zip`；支持导入训练产物
  `deliver-<课程>.zip`，导入完成后**自动按课程配置跑 eval**。底层能力（`remote/bundle.py`
  导出包、`remote/deliver_zip.py` 导入器）同日先落地，本条目只裁决**控制台这一侧**接法。
- **备选与否决**：① 控制台自己拼包（否决——`--export-bundle` 已在 trainer 内，
  重造 = 第二份真相，`bundle.py` 模块注释写明）；② 导入后另写一套评估命令（否决——
  语料口径/双轨种子/账本格式会与 `evalA` 漂，读数无法与训练期对比）；③ 导出互斥键
  在 HTTP 请求里 `add`/`delete`（否决——导出跑几分钟，等于没有锁，第二次点会起第二个
  `run_rl` 抢同一门课的锁）；④ 上传体在控制台解包/校验（否决——zip 是人搬来的、
  最不可信，三道门（zip-slip / 形状 / 课程对账）留在 python 一侧，控制台只挡文件名课程
  与体积）。
- **决定**：
  1. **智能在 python 一侧，控制台只做三件事**：拼 argv（`--course/--ppo remote/--run-iters -1/
     --export-bundle <abs>`）、起一次性 detach 进程（日志 `logs/<课>/export-bundle.log`，
     **不注册组件**——进账本会被监督器当「该重启的组件」）、把产出文件交给浏览器
     （`GET /api/taskBundle` 流式 `Bun.file` + Content-Disposition）。
  2. **导入 = 上传（multipart，不走 JSON 动作层）+ `python -m remote.deliver_zip`（同步，
     调用方需要它的结果）+ 接着起 `evalA`**。评估评**包里末轮**权重、用课程配置语料；
     评估起不来**不算导入失败**（产物已落地可读，那是这一半的全部价值），响应里明说原因。
  3. `evalA` 唯一启动点抽到 `eval-a-run.ts`：按钮与「导入后自动评估」共享命令**与互斥键
     （`eval:A`）**——两处各写一份会出现「按钮说在跑、导入那边不知道」。
  4. 跨语言常量（`DELIVER_IMPORT_JSON=` / `deliver-`）单列 `bundles/marks.ts`，测试直接读
     python 源码对账：改一边忘另一边会红（写岔是**静默**的，控制台会把「导入失败」错报）。
- **落地时抓到的两个缺陷**（均有回归）：① **导出互斥键**：键必须由**子进程退出**释放
  （轮询 pid），在请求里删 = 没有锁；② **`--export-bundle` 被轮内 shard 门误杀**——导出
  既不发 job 也不训练，`rollout_spec` 非空 + traj 有历史残留 shard 会命中「M3 上云轮必须
  空 shard」⇒ 任何跑过一轮的课都导不出包（实测 c6-chip）。判定抽成纯函数
  `_gate_round_shards`，例外**只**覆盖导出（`tests/trainer/test_export_shard_gate.py` 同时钉住
  「关掉 exporting 两条门照旧生效」，防顺手删门）。
- **边界（未做）**：① 真云端端到端一次（本机无节点）；② 导入是**同步**阻塞（几 MB 秒级，
  几十 MB 会让控制台这段时间不响应轮询——可接受，量大再挪后台+状态位）；③ 导出期间刷新
  页面会丢「生成中」态（只轮询产出文件）。
- **落地**：`dashboard/src/server/bundles/{export,import,marks}.ts`（新）、
  `server/run-python.ts`（新：一次性 python 的唯一入口）、`server/eval-a-run.ts`（新）、
  `server/server.ts`（`POST /api/deliverUpload` + `GET /api/taskBundle[Info]`，全部落在
  既有回环门控之后）、`web/app/panels/TaskBundlePanel.tsx`（新）+ `api-client.ts`、
  `api/route.ts`（`exportTaskBundle`，`evalA` 改调共享启动器）；回归：
  `dashboard/tests/server-api-task-bundle.test.ts`(17) +
  `nn-training/tests/{test_deliver_zip,test_export_shard_gate}.py`。

---

### §2026-09-19-goalnn-console-course-mode-toggle（2026-09-19，plan R3-2：控制台每课离线/在线开关 + 意图回灌）

**背景**：hub 的「离线课」语义**早就实现且被 e2e 钉住**（`POST /admin/courses?mode=offline`：
不实时派发、只收 it 权重/指标回传），但**全仓没有任何控制台代码调它**——面板上只有一个只读
徽标，想真用这个闸只能手敲 curl；而且 hub 的 `mode` 是 **volatile**（重启回启动参数）⇒
hub 一重启就**静默**恢复派发。这是「功能存在但不可达 + 重启即失忆」的两层缺口。

**定案（`actions/course-mode.ts` + 总览卡开关）**：

1. **热切 + 意图落盘**（`setCourseMode`）：调 hub `/admin/courses` 后把意图写进
   `console-state.courseModes[课]`（additive 键，旧 state 文件读作空表）。
2. **起 hub 时回灌**（`restoreCourseModes`，接在 `startComponent('hubServer')` 的两个分支上）：
   ① **两种模式都发**（不是只补 offline）——hub 可能被以别的启动参数拉起来（例如
   `--offline c5`），只补 offline 会让「我明明点过在线」惄惄失效；② 「已运行」那条早退路径
   也回灌（hub 可能是手敲命令/别的终端拉起来的）。
3. **hub 拒绝/不可达 → 意图照样落盘**并如实报告「已记录，但 hub 未接受：<原因>（起 hub 时
   会按意图回灌）」：运维的决定不因为 hub 没起来而蒸发；但**也不谎报切换成功**。
4. **开关只在 hub 认识这门课时出现**（`hubOnline && hubSeen`）：hub 不认识就 400，
   给按钮等于给一个假承诺；开关是行按钮的**兄弟节点**（行本身是 `<button>`，嵌套 button 非法），
   hub 无应答时整个开关都不渲染。
5. 新增 `hubSetCourseMode`（`stack/hub-admin.ts`）：与 halt/resume 同性质的 `/admin/*` 客户端，
   返回人读错误而非抛（观测/运维面不得把页面带崩）。

**回归**：`dashboard/tests/course-mode.test.ts`（11 例：请求形状与 Bearer / 意图落盘 / 幂等重发文案 /
400 与连接被拒都**保留意图**且不抛 / 非法模式与空课程**一次都不打 hub** / 回灌两种模式都发 /
全失败逐课点名 / 无意图 → 空摘要 / 旧文件与脏键归一化）+ 总览面板 3 例（开关只在 hubSeen 时出现 /
文案按模式反转且行按钮仍 4 个 / 无 onAction 或 hub 无应答都不渲染 + `setCourseMode` 在面板与路由
**两侧**存在的接线断言）。gate：dashboard **588 pass / 0 fail**（574 → 588）+ `tsc --noEmit` 干净。

**仍未做**：操作面（单例 `trainingLoop` 卡片 + 「入队/暂停该课」）——暂停需要一个**跨进程控制通道**
（控制台不能直接调 python supervisor），需先定形态再动训练侧调度环。

---

---

### §2026-09-18-goalnn-console-worker-register-and-overview（2026-09-18，用户指令：控制台 worker 登记入口 UI + 面板重组）

- **背景**：P1 的 python 侧（多课程单 hub + hub 中介 push 派发）已就位，但控制台还停在单课程时代：课程 select 在 hub 运行时**被锁死**（§367 的保护，当时 hub 按课程建 jobRoot/日志目录——那个前提已被「单进程托管 N 份账本」推翻），「正在训练」只高亮**一门**课（多课程并行时其余在训课程在界面上隐形），`/admin/queue` 与 `/admin/push-workers` 两个观测面**没有任何读方**，worker 登记只能手改 rl-config。用户口径（本次）：dashboard 提供 worker 登记入口、回填 rl-config.json、hub 周期 ping 检测联通。
- **决定**：
  - **登记 = 配置编辑，不是第二份登记表**：面板只 upsert rl-config `nodes[]` 里那条 `gpu_push` 条目（hub 按 mtime 热重载），写完顺手 `POST /admin/push-workers {action:"reload"}` **best-effort** 让 hub 立刻拾取（失败不算失败——配置已落盘，下一拍热重载兜底）。两处各存一份登记必然漂。
  - **探活失败不拦登记**：云机还没开机是常态，拒登记会把「先配好、再开机」这条路堵死。返回值如实分流——`ok:true`（ping 通）/ `ok:false`（已登记但 `/ping` 不通，并点名查 worker_server / 隧道 / authKey），与 `setNodeConcurrency` 的 `done(smoke.passed, …)` 同款语义。
  - **课程指针收口**：改 url 或删节点时，`courses.<课>.push_node_url` 里指向旧 URL 的指针**一并改写/清除**。留着它就是「指向 config 里不存在的 URL」⇒ python `_gpu_push_nodes` 匹配 0 个节点后**静默回落 pull**，而操作员看到的一切正常（2026-09-15 同类事故的入口）。
  - **两列探活刻意分开**：面板直探 `{url}/ping`（登记那一刻的体检）与 hub 周期探活结论（调度器此刻认不认为它在线的**唯一判据**）各占一列；两列不一致本身就是信号（面板通而 hub 判离线 ⇒ hub 还没重载配置）。
  - **课程 select 解除锁定**（含历史课程自由可切）：切课程只改「本浏览器看哪门课」+ 本机操作员课程，不碰任何在训进程；多课程并行下旧锁定会把查看/切换彻底锁死。
  - **「在训课程」的唯一判据 = registry 里 `trainingLoop` 进程存活**（服务端 stamp `trainingCourses`，课程 select 的 🔥 与总览的「在训」列同源）。不问 hub（它只知谁派过活，训练停在两轮之间时一无所知），不问 console-state（那是「在看的课」）。
  - **并行总览**：hub 行（应答基址 / 在派发课程数 / 活跃 worker 数 / 竞速 / 停机 / **最近派发**=轮转游标）+ 每课一行（在训 / 离线 / iter / 队列深度 / 在飞）。这一行回答的是「某门课为什么在饿着」的四种可能，在日志里要靠猜。
  - **每课 iter 取账本尾行、且只认 `iteration` 事件**：`training_log.jsonl` 是**多写者**文件（训练侧写 iteration，hub 追加 job_completed/job_failed），把 `job_completed` 的 it 当轮次会读出「还没跑完的那一轮」。
  - **hub 基址解析不新增配置键**：按 registry 里**活着**的 hub 条目逐个试 `/admin/queue`，第一个应答者即观测源。单 hub 服务多课（新形状）与每课一 hub（旧形状）都能读对；都没有 → null，面板显示「hub 无应答」而不是编一个地址。
  - **观测面一律容错**：任何失败（无 hub / 401 / 坏 JSON / 账本不可读）→ null/空态/零值，绝不把 `/api/state` 带崩；总览与登记表共用一次 hub 探测（5s TTL + 单飞）——进程级全局观测不该按查看课程各探一遍。
- **备选与否决**：把登记做成控制台自己的 worker 表 —— 否（hub 与训练侧都按 rl-config 判定，第二份表 = 三处口径）；登记时 ping 不通即拒 —— 否（见上，堵死正常工序）；把总览塞进慢快照 —— 否（慢快照按课程键控，进程级全局观测会乘上查看课程数）；由 hub 的 course 表推「在训」 —— 否（hub 不知道训练循环是否停在两轮之间）；**组件卡片按「单例角色 / 按课程」拆两种形状** —— **推迟**：卡片的数据源仍是 per-course 账本条目，而 hub/隧道收敛为单例（单隧道那一步）之前拆形状只会做出一个「看着像已经支持多课程」的假象。
- **违反后果**：面板另存一份登记 ⇒ 三处漂、hub 与训练侧对「哪几台能接活」判断不一致（症状是 job 永远躺在队首）；登记拒掉 ping 不通的机器 ⇒ 正常工序被堵、操作员绕开面板去手改配置；改 url 不收口课程指针 ⇒ 指向死 URL ⇒ python 静默回落 pull（故障被伪装成正常）；用 hub 的 job 历史判「在训」⇒ 训练间歇期课程被从 UI 上抹掉；把 `job_completed.it` 当轮次 ⇒ 总览显示还没跑完的那一轮。
- **落地**：`dashboard/src/web/view/course-overview.ts`（新：视图类型 + `parseHubQueue` / `latestIterFromLedgerTail` / `overviewCourseNames` / `buildCourseRows` / `validWorkerId`）、`dashboard/src/stack/hub-admin.ts`（新：`hubCandidates` / `liveHub` / `hubPushWorkers` / `hubReloadPushWorkers` / `probePushWorker` / `withWorkerProbes`）、`dashboard/src/server/api/overview.ts`（新：`trainingCourses` / `getHubAdmin` 5s 缓存 + 单飞 / `buildOverview` / `buildWorkerRegistry` / `courseIter`）、`dashboard/src/server/actions/workers.ts`（新：`registerPushWorker` / `removePushWorker` / `reloadPushWorkers`）、`dashboard/src/server/api/route.ts`（三个动作接线）、`dashboard/src/server/server.ts`（动作后与慢快照同一时机置空 hub 观测缓存——一个失效点，不在 route 层重复）、`dashboard/src/server/api/state-view.ts`（注入 `trainingCourses` / `overview` / `workerRegistry`）、`dashboard/src/web/app/panels/CourseOverview.tsx`（新）、`dashboard/src/web/app/panels/WorkerRegistry.tsx`（新，表单独立成 `WorkerForm` 以便 SSR 断言）、`dashboard/src/web/app/app.tsx`（解锁课程 select、在训课程全高亮、挂载两个面板）、`dashboard/src/web/theme.css`（`.tc-cov*` / `.tc-wreg*`）；回归：`dashboard/tests/server-api-overview.test.ts`（12 例）、`dashboard/tests/server-actions-worker-register.test.ts`（16 例）、`dashboard/tests/web-app-course-overview.test.ts`（12 例【今 → `dashboard/tests/web-app-coursematrix.test.ts`——P2a 面板断言汇合处】），并改写 `dashboard/tests/web-ssr-readonly.test.ts` 的课程 select 用例（锁定语义随本轮变更）。
- **本轮未做（P1 余下）**：① 单隧道——hub / cloudflared / trainingLoop 收敛为单例（现在仍是 per-course 拉起），随之把组件卡片拆成「单例角色」与「按课程」两种形状；② 多课程单 hub 的端到端 e2e（训练侧 hubpush → hub → 真 worker_server + 假 PPO）。

---

### §2026-09-19-goalnn-console-card-families（2026-09-19，R3-3：组件卡按「单例角色 vs 按课程」分族）

- **背景**：控制台把六个受管组件排成一行 chips，谁跟课程绑定、谁是全机/全局一份，只能靠 `<b>共享</b>` 这一个布尔徽章与操作员的记忆区分。两条具体误读都是这台机器上真会发生的：① hub/隧道已单例（§2026-09-18），但卡片仍按「当前查看的课」渲染，操作员会给这门课**再起一个 hub**（第二个实例抢同一端口）；② trainer 卡片看着像全局对象，但按下去起的是**当前查看的那门课**——换课程 = 换对象这件事在视觉上没有任何提示。
- **决定**：把「作用域」提升为一等事实，卡片按它分族渲染（`web/view/component-groups.ts`）。
  - **三态作用域由 `core/registry.ts::componentScope(key)` 单点给出**（`singleton` = selfNode / `shared` = hub·隧道（账本槽恒 `''`）/ `course` = 其余），服务端算一次填进 `ComponentView.scope`；客户端**不许**自己按 key 猜。
  - **族归属 = scope 的函数**，视图层**不写**「哪些 key 属于哪一族」的名单：族名单一旦与账本槽位规则漂开，症状是某个组件从 UI 上**消失**（而它照样被启动、被监督、被冒烟）。面板只负责画。
  - **节点面例外声明成数据**（`NODE_FACE_COMPONENTS = ['workerServe']`），不再用面板里的一行 `filter` 静默过滤：`worker_server` 的语义轴是节点/GPU 身份（id/url/concurrency 都是节点的，hub 的 push 派发与竞速也按节点算），卡片行再渲染一份就与节点行出现「同一件事两个入口」。`LogNavCard` 复用同一常量（两处 filter 漂开 = 某个组件某处消失）。
  - **组内顺序是纯化妆**（`ORDER` 表；未列出的 key 落组尾但**不丢**），**空组不渲染**（没东西可说时不留空壳）。族标题 + 悬停说明上屏（「与课程数量无关」/「卡片上的对象是当前查看的那门课」）。
  - **`scope` 缺省/未知 ⇒ 按 `course` 渲染**（单侧保守，与 loop-queue 的 `kind` 同一条规矩）：少一个徽章只是少信息；凭空空贴「共享」会让操作员以为「停它就是停全局」（而它其实只停本课）——假承诺比缺标签贵。
  - 徽章只标 scope 说不出来的那件事：`shared` ⇒ 「共享」、`singleton` ⇒ 「单例」、`course` ⇒ **无徽章**（按课程是默认语义，组标题已说；每行再挂一个只是噪声）。
- **备选与否决**：① 继续排一行、只加徽章——否（这正是问题本身：单例角色与按课对象混在一个序列里）；② 在面板里写两族 key 名单——否（第二份真相，且新增组件会静默落进没人认识的桶）；③ 保留 `shared` 布尔再另加 `scope`——否（两个字段 = 两个真相，必然漂开）；④ 顺手把 trainer/localWorker 的账本键也收敛成共享槽——**本轮不做**（见下）。
- **违反后果**：任何客户端按 key 自建族别名，都会在 registry 改规则的那天让某个组件**静默消失**；任何把 `shared` 语义空贴给按课程组件的写法，都会把「只停本课」演成「停全局」。
- **落地**：`core/registry.ts`（`ComponentScope` + `componentScope`）· `server/api/views.ts`（`ComponentView.scope` 取代 `shared`）· `web/view/component-groups.ts`（新：`cardFamilies` / `scopeBadge` / `NODE_FACE_COMPONENTS` / `FAMILY_META`）· `web/app/panels/ComponentCards.tsx`（分组渲染）· `web/app/panels/LogNavCard.tsx`（复用例外常量）· `web/theme.css`（`.tc-comps__group*` / `.tc-cc__scope--*`）。回归：`tests/web-component-groups.test.ts`(11：分族与族内顺序 / 节点面例外是真组件 / **全组件恰好归属一处** / **与 registry 判据对拍** / `scope` 缺省保守 / 未列出的 key 不丢 / 空组不渲染 / 不改动调用方数组 / 徽章三态) · `tests/web-components.test.ts`（分族 SSR：两组标题与 `data-family`、族内顺序、共享×2+单例×1、节点面组件不在卡行）· `tests/single-hub-tunnel.test.ts`（`.shared` → `.scope`）。进度 `docs/nn/console.md` §7。
- **未做（明确记录，不是漏）**：账本键的真正收敛——`trainingLoop`/`localWorker` 仍是 per-course 键（控制台仍按课起 `trainer/run_rl.py --course`，尽管训练侧已有 `--serve` 单进程服务所有课程），`workerServe` 仍住 per-course 表（轴却是节点）。那是**启动面/监督面**的改动（含 `TrainLaunchModal` 的精简与旧条目换代接管），与本轮的「把两族读出来、说清楚」是两件事；本轮的分族恰好是它的前置（换成共享槽后，课程面只剩数据、进程面全在服务面）。
- **一条构建期坑（值得记）**：客户端代码里写**未加引号的 `node:` 对象键**（`{ node: [] }`）会让三份 bundle 全红——`server/build.ts` 的禁词门禁把 `node:` 当「引入了 node 内置模块」。本文件已在 `ComponentFamilyId` 注释里写明。

---

### §2026-09-19-console-node-wallsec（2026-09-19，用户指令：节点统计新增训练机侧平均墙钟）

- **背景**：节点统计「平均耗时」= meta `elapsedSec` 滑动均值；该字段是**节点侧**接单→
  结果就绪（sampler-agent `stampServiceSec`，含冷启动，**不含**训练机↔节点网络）。用户
  要求另加一列训练机侧墙钟，观测派发→结算的真实回传成本。
- **备选与否决**：把 trainer 墙钟**覆盖**进 `elapsedSec` —— 否，摧毁节点算力横向比
  （2026-09-06 口径升级正是为对齐 local/remote 服务时长）；只改 dashboard 从现有
  字段反推网络 —— 否，meta 无派发时刻，推不出来；在 agent 侧再起一个计时器写第二
  字段 —— 否，网络段只在 trainer 视角完整，节点侧测不到提交/回传。
- **决定**：双字段并列，互不覆盖。`wallSec` = **本 worker 本 attempt** 派发→结算墙钟
  （`t_task_start` 本地量，**勿读** `inflight_ts[task]`——竞速副本会覆盖）；成功结算时
  写入 `dist-agent-meta.jsonl` + summary。dashboard 聚合 `avgWallSec`（≤50 滑动，与
  `avgElapsedSec` 同窗），NodeStats 新列「机侧墙钟」。历史 meta 无 `wallSec` → 显示 `-`。
  含网络/异步轮询/排队，**不是**纯 RTT；慢节点判定仍用服务时长，不改 `isSlowNode`。
- **违反后果**：覆盖 `elapsedSec` ⇒ 节点算力对比被网络污染；用 `inflight_ts` 算墙钟
  ⇒ 竞速赢家的墙钟被输家起点抬高/压低；把墙钟当 ping 用 ⇒ 轮询间隔被误读成故障。
- **落地**：`nn-training/rl/{dispatch,queue,eval_dispatch}.py`（meta `wallSec`）；
  `dashboard/src/server/pool-history.ts`（`pushWindowSample`/`windowMeanSec`/`avgWallSec`）、
  `pool-types.ts`/`api/pool.ts`/`NodeStats.tsx`；回归 `dashboard/tests/server-pool-history.test.ts`。

---

### §2026-09-19-evalboard-phase0-census（2026-09-19，Phase 0 逐敌种画像进 EvalStore schema（中方案 P1））

- **背景**：T5 主端点 = power 曝光归一命中/千 tick（七列：hitsByKind/killsByKind/
  exposureByKind/firstHitKind/firstKillKind/killOrder/killerKinds）。报告层已有这七列
  （`export-eval-game.ts` 顶层，同日早些时候落地），但 A/B/C/m1 四条逐局行构造点都没搬
  ⇒ EvalStore（唯一账本，§3.1）查不到分敌种读数。用户拍板「中方案」：列进 schema +
  判决批走 B 层（P2/P3 见 `docs/evalboard-phase0-census.md`）。
- **备选与否决**：① 维持现状（判决只读临时自造 JSONL）——否，账本永不沉淀分敌种读数、
  控制台无法看；② 只给 A 层行加列 —— 否，B/C 批（判决批的宿主）同样要读；③ 把七列塞
  `scorable.telemetry` 靠 `eval_loot_fields` 回退 —— 否，形态不同（telemetry 是标量，
  这七列是 4 元数组 + 序列表），且无端改 codehash 集内文件的报告形态；④ 直接进
  `REQUIRED_FIELDS` 不设豁免 —— 否，本批次之前的资产行会全量报缺（P0 覆盖率要求
  100% **或明示豁免**）。
- **决定**：`biz/eval_local.py::eval_census_fields` 单源（**只认顶层**，缺键 = None
  不伪造），A/B/C/m1 四个写点接线；`ingest.ts` 映射（畸形计数列/非字符串归零或空）；
  `store.ts` 七列进 `EvalGameRow` + `GAMEPLAY_FIELDS` + `REQUIRED_FIELDS`，并新增
  `PHASE0_FIELDS` 作为**旧资产行的明示豁免清单**（豁免由调用方传，不写死在
  `coverageReport` 里）。
- **违反后果**：七列改走 telemetry 回退 ⇒ 同一字段两种形态、旧值真假难辨；缺键填零
  却不进豁免清单 ⇒ 覆盖率报表冤报旧行、真缺失被噪声淹没；把七列排除在
  `GAMEPLAY_FIELDS` 外 ⇒ 双跑不一致无人发现（§3.4 确定性契约失效）。
- **落地**：`nn-training/biz/eval_local.py`（`EVAL_CENSUS_KEYS` / `eval_census_fields`）、
  `rl/{eval_dispatch,batch_eval,eval_a_once,eval_ingest}.py`；`dashboard/src/evalboard/
  {ingest,store}.ts`；回归 `nn-training/tests/worker/test_eval_census_fields.py`（5 例）+  
  `dashboard/tests/evalboard-{ingest,store}.test.ts`（映射/豁免）。验证：真实
  `_eval_report.json` 七列齐全可抽；nn-python-gate 1263 绿 · dashboard 513 绿 +
  typecheck · 根 `bun run check` 1875 绿。

---

### §2026-09-20-dashboard-shell-routing（2026-09-20，训练控制台信息架构重设计 P0：应用外壳 + 路由化详情页；**路由实现 = 单 bundle + 服务端路由 SSR + pushState**）

**背景**：控制台是单列纵向堆叠的 12 个平权面板（无分区/无导航），四类详情（指标/传输/节点统计/日志）
住在全屏模态抽屉里（**没有 URL**：看不到也分享不了「我在看这个视图」），课程选择器（整页主语）被
`flex: 1` 挤在顶栏正中间与状态 chip 抢权重，底部还有一段 299 字的说明文字占了主版面最长的文本块。
全部问题按编号列在 `docs/dashboard-redesign.md` §1.2（C1–C13），目标形态在 §3。

**决定（P0 已落地）**：
1. **外壳**：`Sidebar(216px) + Topbar(56px) + 主内容`（`web/app/shell/{Shell,Sidebar,Topbar}.tsx`）。
   课程选择器 + 触发门禁 + 刷新间隔一并移入**侧栏底部**——课程是整页主语，位置固定且全页唯一；
   顶栏只剩「本页（标题 + 这一页回答什么）」与「全局状态（阶段/在训/节点/连接 + ⟳ + 更新时间）」。
2. **详情路由化**：`/metrics` · `/nodes` · `/wire` 三个新路由接管原抽屉三个 tab；**`Drawer.tsx` 删除**
   （无引用、无测试）。`/eval` 与 `/log/<key>` 维持独立页与独立 bundle，不并入控制台路由表。
3. **路由真相只有一份**：`web/view/routes.ts`（`PageKey` / `PAGES` / `NAV_ITEMS` / `pageForPath` /
   `bootstrapPage`，纯函数）。服务端 `server.ts` 通过 `pageForPath(url.pathname)` 判定页面并
   `renderConsolePage(state, { page })` 注入 `window.__INITIAL__.page`，客户端据此渲染首帧。
4. **首帧不读 `location`**：`page` 由服务端 stamp 决定（客户端用 `canonicalPath(page)` 推导航激活态），
   挂载后的 effect 才按 URL 校准 + 监听 `popstate`。理由同既有 hydrate 纪律（SSR 无 `location`，
   首帧读浏览器状态 = 水合错配）。

**被否方案**：① **每页一个独立 bundle**（`/metrics.js` `/nodes.js` `/wire.js`）——三页共用同一份
`/api/state` 快照，页面差异只是「渲染哪部分」；独立 bundle 换来 3 次额外构建、3 份 SSR 入口、3 套
hydrate 路径，而收益只有体积（当前 app 包 68.7KB / 预算 150KB，远未吃满）。② **保留模态抽屉只重做视觉**
——C2 的核心损失是「没有 URL + 打断监控上下文」，换皮不解决。③ **只读时物理禁用动作按钮**
（原设计倾向）——owner 拍板维持既有哲学（物理禁用会让组件区灰败破碎），只读可见性改由
侧栏常驻 `tc-lock` 锁徽标 + 首屏一次性横幅承担（`docs/dashboard-redesign.md` §7 O1–O4）。

**落地范围**：`web/view/{routes.ts,format.ts(fmtElapsed)}` · `web/app/shell/{Shell,Sidebar,Topbar}.tsx` ·
`web/app/app.tsx`（外壳 + 四页分派）· `web/render.tsx`（`ConsolePageOpts.page`）· `web/app/index.tsx`
（`ConsoleBootstrap`）· `server/server.ts`（页面族路由）· `theme.css`（外壳 token + 12 栏栅格 + 三档响应式）。
**删除**：`web/components/Drawer.tsx`。**尚未做（P1–P4）**：统一行原语 `StatusRow`（现 4 套行式实现）·
`CourseMatrix` 合并「并行课程总览 + 训练调度器」· `AlertDock` 合并 7 类横幅 · `KpiStrip` ·
空态四态 · 底部大段说明拆进各页口径折叠块 · 字号阶梯全量替换（现正文仍 11.5–12.5px）。

**配套回归**（新增/改写）：`tests/web-view-routes.test.ts`（新，22 例：路径归一化/往返一致/URL 带课程/
导航激活/路由表结构约束/引导载荷三层回退）· `web-ssr-console.test.ts`（改用 `#root` 切片断言 DOM——
整个 `theme.css` 被内联进 `<style>`，类名断言此前靠样式表文本**假通过**；顺带揪出 `tc-cc__name` 只存在于
CSS 里的空断言）· `web-wire-panel-wiring.test.ts`（抽屉接线 → 路由表/服务端/分派三处接线）·
`web-ssr-readonly.test.ts`（角标 `tc-badge--ro` → 侧栏 `tc-lock`；标签文案「正在训练：」→「还有在训：」
——后者会被读成「当前查看的这门在训」，而标签列的恰恰是别的课）。

**证据**：`cd dashboard` — `bun run typecheck` ✓ · `oxlint` 0 警告 0 错误 · `bun run test` **746 pass / 0 fail**
（P0 前基线 717 pass / 86 文件）· `bun src/server/build.ts` 三份 bundle 全绿（app 68.7KB gzip）。

**已知局限**：① P0 只做外壳与路由，页面内仍是单列堆叠（栅格与面板归组是 P1/P2）；② 概览页三个面板
（`MetricsTable`/`NodeStats`）仍带 `tc-drawer__panel` 类——抽屉没了但类名沿用，重命名随 P3 的 CSS 清理；
③ `LogNavCard` 暂留在总览底部（与组件卡的「≡ 日志」入口职责有重叠，是否下线待 P3 定）。

**P1 续（同一轮工作：行原语）**：四套「一行实体 + 状态 + 指标 + 动作」实现（`tc-comps` chip /
`tc-npill` / `tc-wreg__pill` / `tc-cov__row`·`tc-loopq__row`）收敛为 `StatusRow` 单一原语
（配 `StatusDot` / `SectionHeader` / `Empty`）；组件卡、节点行、worker 登记行已迁移，
课程矩阵两行随 P2 合并时迁移。同类问题的第二个实例一并收敛（`docs/dashboard-redesign.md` §1.2
新增 **C14**）：**动作结果反馈 6 处手写、5 种样式**（其中一处漏了 `tc-muted` 因而不灰，一处误用
卡片页脚样式 `tc-caption` 而多画一条上边框）→ `InlineNotice`。

**决定**：
1. **动作反馈分两层，原计划的 `Toast` 作废**：`components/Flash.tsx` **本就是**右上角浮层
   （`position: fixed` + 8s 自动隐藏），不存在「顶部 `Flash` 行」可替代——按原计划再新增 `Toast`
   只会造出**第七处**同类实现。定为：跨面板的全局动作 → `Flash` 浮层；面板局部动作 →
   `InlineNotice` **就地**（「在哪个按钮旁边」正是它的信息价值，搬到屏幕角落是净损失）。
2. **不给 dashboard web 测试加 DOM 夹具**：实测 `preact-render-to-string` **丢弃全部事件处理器**
   （`h('pre', {onClick}, 'x')` → `<pre>x</pre>`），而本仓 web 测试全是 SSR、无 `happy-dom`/`jsdom`。
   于是**交互行为类缺陷在 HTML 上不可观测**，断言拦不住——实例：旧 `tc-cc__detail` 是
   `<pre onClick={close}>`，在日志尾部拖选文字一按鼠标就误收起，而任何 SSR 断言都看不见它。
   选择**不加依赖**（MANIFEST §14 零新依赖 + dashboard 自包含纪律），改用「结构断言钉形状 +
   交互缺陷靠读代码评审」，并把这条局限写在用例头注里。**写新 web 用例时不要以为 SSR 断言
   守住了点击行为。**

**P1 证据**：`cd dashboard` — `bun run typecheck` ✓ · `bun run test` **776 pass / 0 fail**
（P1 前 746）· `bun src/server/build.ts` 三份 bundle 绿（app **69,987 B gzip** / 预算 150 KB）。

**P2a 续（同一轮工作：课程矩阵）**：「并行课程总览」（hub 侧：注册/离线/队列/离线段）与
「训练调度器」（训练侧：指针/卡在哪一步/在等什么）两张各写半边的表，按课程名 **outer join**
合并为一张（C5）。新增 `web/view/course-matrix.ts`（纯函数）与 `web/app/panels/CourseMatrix.tsx`；
**删除** `CourseOverview.tsx` · `LoopQueue.tsx` 与两套行样式（`.tc-cov__*` / `.tc-loopq__*`，~335 行 CSS）。
合并的产出不是「少一块卡」，而是**两条从前两边的表各自都看不见的矛盾**上屏：

- `本机·在训（hub 未注册）`（warn）——rollout 在跑、hub 的课程表里没有它 ⇒ **PPO job 永远不会被派发**；
- `hub·无进程`（warn）——hub 在给它派活（`queuePending > 0 ∨ inflight > 0`）、没有任何进程推进它
  ⇒ **job 堆着没人消费**。**开课标记缺失（已停课）⇒ `未在训`**，哪怕 hub 还压着残留 job
  （2026-11-02 用户两次报障 z4-polish / z4-pick-wall / z4-pick-approach：旧判据只看
  `hubSeen ∧ 没进程`，把停课报成「在线，却没有任何进程推进它」；`enabledCourses` 现已从
  `app.tsx` 穿到 `courseStatus` / `matrixStatus` / `mergeCourseRows` / `recentCourseViews`）。

★ 2026-11-02（用户口径，与 pill 同一套 `环节·归属`）：矩阵自己生成的词都带**出处**——
`hub·队列 N / 在飞 M`、`hub·停派`、`云机·接管 / 云机·掉线 / 云机·待接管 / 云机·运行中（已回传 N 轮）`、
`本机·在训 / 本机·待进程`；「训练侧 · 在等什么」列是短词（`采集` / `PPO·已发布` /
`门禁` / `记账` / `评估` / `导出` / `准备` / `收尾` / `PPO·待发布` / `无待办` / `云机·接管` /
`配置·阻塞`），训练进程的整句原话逐字进悬停（短词不丢信息）。
旧词 `接管中（云机）/ 接管中·不派发 / 等待接管` 退役——同屏两种说法是 2026-10-04 那类矛盾的来源。
  这条在合并前长得像普通的「停」（前者的两半在各自表里都完全正常）。

**决定**：
1. **矩阵用真 `<table>`，不用 `StatusRow` 芯片行**（与 `docs/dashboard-redesign.md` §4.2 的初稿相反）。
   `StatusRow` 是 `inline-flex` 芯片行、**跨行不对齐**；矩阵七列要**竖着比**（哪门课队列最深 /
   段内停最久），芯片拼出来的「表」同一列每行宽度不同，比较只能靠读。矩阵复用 `.tc-table` 基础
   样式 + `tabular-nums`；**状态词表与语义档仍归 `matrixStatus` + `StatusDot` 一处**（一个状态只有
   一个说法、一个色）——这条才是「同一语义只有一个原语」的实质。
2. **「在训」判据两半同源，故不设「两表说法不一」的冲突**：服务端把 `trainingFromQueue`
   （调度器存活 ∧ 该课未收官）**同时**喂给 overview 与 loopQueue，它们不会互相矛盾。会打架的是
   **hub 注册与否 × 进程死活**，冲突判定因此建在这两条上。
3. **状态词表择一：`未在训` 胜过 `停`**（同一局面两张表说法不同，合并必须选一个）。`停` 暗含
   「被停过」这个我们**看不到**的事实。
4. **矩阵两区通用**（不再 `isBc` 门控）：它是跨课程表、行自带 BC/RL 徽标；按「当前查看的课
   是不是 BC」隐藏它，等于又回到 C5。

**顺手修掉的真 bug**：原 `rowBadge` 的判据 `!hubSeen && training` 在 **hub 无应答**时也成立
（队列整个读不到 ⇒ `hubSeen` 恒 false），于是每个在训课程都被贴上「hub 未注册」+「以 `--course`
重启 hub」的**假诊断**，而同一张卡的表头正写着「hub 无应答」。新判据以 `hubOnline` 为前提，
配两条回归闸（`web-course-matrix.test.ts` 与 `web-app-coursematrix.test.ts`）。

**P2a 证据**：`bun run test` **804 pass / 0 fail**（90 文件；P2a 前 776 / 88）· `typecheck` ✓ ·
`oxlint` 0/0 · `oxfmt` clean · 三份 bundle 绿（app **71,746 B gzip** / 预算 150 KB）。

### §2026-09-20-dashboard-shell-routing — P2b 续（KPI 条 + 告警坞）

**背景**：总览页首屏没有任何**结论性读数**（胜率/阶段/算力/队列散在 5 块卡里，要滚屏拼），
而页面顶部同时最多堆 **6 条同权重横幅**（停机 / 已恢复 / 训练完成 / PPO 排队超时 / 课程编辑被拒 /
只读），谁更急、哪条已被 ack 过，全靠人读文字判断；`cloudHaltAcks` / `tc.ro-banner-dismissed` 等
本地态也因此散在 3 处各自读写。

**决定**：
1. **横幅收敛为「告警坞」（`components/AlertDock.tsx` + `view/alerts.ts`）**：条目化 + 按严重度
   `err > warn > info > history` 排序 + 默认展 2 条、其余折成「还有 N 条 ▸」；**全空时整坞不渲染**
   （空坞等于给「一切正常」再画一块卡）。本地态读写与判据收进 `alerts.ts` 一处，组件纯渲染。
2. **`title` 与 `detail` 分层而不是删信息**：`title` 是「只读第一行就能决策」的结论，原来那句长文案
   **一字未删**地降到 `detail`——弱化的是排版层级，不是信息量。
3. **`resume`（真调 API）与 `ack`（只写本地）在类型上分开**：两者长得像「按钮」，但一个会改训练
   状态、一个只改本机可见性；混为一谈会在只读/LAN 场景点错。只读提示的 `ack` 走**自己的固定键**
   （`tc.ro-banner-dismissed`），不复用停机那种按事件身份（`cloudHaltAcks[<id>]`）的键。
4. **只读横幅归 `info`，且是坞里唯一的会话属性条目**：它带「关闭」语义（与其它 5 条事件型
   警告不同）——是**会话属性**而非事件。常驻职责仍由侧栏 `tc-lock` 徽标承担，所以关掉它不会
   让人看不见只读态。
5. **KPI 条只给「有时序」的两格画微型走势**（采样胜率 / eval 胜率，52×18 inline SVG，复用仓库
   里早已存在但**零消费者**的 `sparkPoints`）。阶段 / 在训课程 / 算力 / 队列**不补一条平线**——
   平线看起来就是一个「一直没变」的结论，比没有走势更坏；空位留给副读数。
6. **`kpiTiles(state, nowMs)` 用顶栏那个 10s ticker 的 `now`，不取当场 `Date.now()`**：它与顶栏
   阶段 chip 显示同一个阶段的耗时，两处秒数不一致就是 bug。

**顺手补掉一个潜伏 bug（审计 C15）**：`var(--line)` 在 `.tc-cc__scope` / `.tc-mx__singleton` /
`.tc-comps__group + .tc-comps__group` / `.tc-mx__opsep` 四处被用了很久，而 `--line` **从未定义**
——CSS 中无后备值的 `var()` 会让**整条声明作废**，于是两个徽章的描边根本没画、矩阵操作列之间
那条 1px 竖线**完全不可见**（P2a 落地时无人察觉，因为「少一条 1px 线」不会让任何断言变红）。
已在 `:root` 补齐。**教训：`var(--x)` 拼错一个 token 名不会报错，只会静默丢弃整条声明——
新写 `var()` 时先 grep 该 token 是否定义过。**

**P2b 证据**：**863 pass / 0 fail**（92 文件；P2a 后 804 / 90）· `typecheck` ✓ · `oxlint` 0/0 ·
`oxfmt` clean · 三份 bundle 绿（app **75,713 B gzip** / 预算 150 KB）。

### §2026-09-20-dashboard-shell-routing — P3 续（抽屉残留清理 + 独立页共用外壳）

**背景**：抽屉 P0 已删，但它的痕迹分三类留着——① `.tc-drawer*` 一整块 CSS 还在服务两个面板；
② `tc-drawer__panel` 这个类名还在两个面板的根节点上（抽屉不存在了，名字无法自解释）；
③ /eval 与 /log 两个**独立 bundle** 各写一个「返回控制台」链接，与控制台没有共享外壳：从侧栏
点进「评估」后侧栏连同六个入口一起消失，那是**导航断层**（进去就出不来，想去节点页得先回总览）。

**决定**：
1. **`tc-drawer__panel` → `tc-panelbody`**（唯一两个消费者：`MetricsTable` / `NodeStats`），
   `.tc-drawer*` 整块（mask / drawer / __hd / __tabs / __tab / __tab--on / __body / __panel）删除。
2. **抽屉回归闸做成三通道**：① 首帧 `#root` 切片（**不含** head 里内联的样式表）无该串；
   ② `src/web/theme.css` 无 `^\.tc-drawer` **规则**（注释里允许留旧名说明改名史，故只锤行首
   选择器而不锤字符串）；③ 遍历 `src/web/**/*.tsx` 无该串。另加**前提闸**（`html` 必含内联样式表），
   免得 ① 退化成永真。原断言只查 `<aside class="tc-drawer"` 一个具体标签——换标签名、或把类名
   写进字符串拼接就漏，那不是闸是装饰。
3. **抽 `app/shell/NavSidebar.tsx`，而不是让独立页硬套 `Sidebar`**。`SidebarProps` 要的是课程
   选择器 / 触发门禁 / 刷新间隔——那是**控制台才拥有的全局设置**（独立页各自的轮询节奏属于页面
   自己）。硬塞就得上假数据（下拉框里列出假的刷新间隔），拿谎话换整齐。故按「**导航 vs 全局设置**」
   切一刀：导航全站共用（含激活判定与 `?course=` 透传），设置各页自持（由可空 `footer` 插槽注入）。
   导航项的点击回调也做成**可空**：不传 = 原生跳转——客户端 pushState 只能在**同一个 bundle** 的
   路由表内切页，独立页拦截四页导航等于白屏。
4. **`Shell` 由「收 props」改成「收节点」**（`sidebar` / `topbar` 为 `ComponentChildren`）：原签名
   已把外壳焊在控制台的数据形状上，独立页永远进不来。节点化之后外壳真的只剩布局（与它自己的
   头注一致：状态与动作的所有权留在各页 App）。
5. **`PAGES` 扩容为 `AnyPageKey`（四页 + eval/log）**，但保留窄的 `PageKey` 用于路由判定——
   独立页**要读同一份元信息**（否则顶栏标题只能写成散落在两个 bundle 里的字面量，两处描述同一页
   迟早不一致），可它们**不参与本 bundle 路由**（`pageForPath` 对它们返回 null；窄类型保证
   `bootstrapPage` 不可能返回独立页）。`Topbar` 随之退化为可复用：`stateView=null` 时不伪造读数、
   `onRetry`/`onRefreshNow` 可空。
6. **两大独立页删掉自己的「返回 / 回去」链接**（由侧栏六个入口取代），页名改由外壳顶栏给；
   /log 的组件名从 `<h1>` 降为 `.tc-loghead__title`（一面一 h1）。

**顺手修掉的两个真缺陷（都是「接进来才看得见」的那类）**：
- **C16：`.tc-row` 在 theme.css 里有两套定义，且在先的那套被静默覆盖**（同为单类选择器，后者胜）。
  旧版是页级「一行控件」的 flex（`gap: sp-6`）+ 搭档 `.tc-col`（**零消费者**）；新版是 P1 引入的
  芯片行（StatusRow）。后果不仅难看：`TaskBundlePanel` 与 `LogNavCard` 的作者发现「行不成行」，
  就地用内联 `style={{display:'flex',gap:8,flexWrap:'wrap',alignItems:'center'}}` 打了补丁
  （这直接解释了审计 C10 的一部分实例）。已删死定义，行布局统一用本就存在的 `.tc-line`，
  并拆掉两处内联补丁。
- **C17：`.tc-evalpage*` 三个类名从未有过任何样式**（`git log -S` 查遍历史确认：不是迁移丢的，
  而是写在标记里就没配过）⇒ 评测页从头到尾没有页级容器（贴窗口边缘、无最大宽、无留白）。
  同类：`.tc-wrap` 只剩日志页一个消费者，与外壳 `.tc-main__body` 职责重叠。两者一并删掉
  ——页面容器一律由外壳给。

**顺手记下的测试纪律（C18）**：删掉日志页「← 返回控制台」按钮后，那条
`expect(html).toContain('返回控制台')` **仍然通过**——因为整个 `theme.css` 被内联进 `<style>`，
而新写的一条 **CSS 注释**里恰好写着那几个字。**断言实际检查的是样式表文本**。两个独立页的
测试文件已同规改为先切 `#root` 再断言（与 `web-ssr-console.test.ts::body()` 一致）。

**P3 证据**：**867 pass / 0 fail**（92 文件；P2b 后 863）· `typecheck` ✓ · `oxlint` 0/0 ·
`oxfmt` clean · 三份 bundle 绿（app **75,872 B** / log **16,046 B** / eval **21,049 B** gzip）。

### §2026-09-20-metric-table-single-home（2026-09-20，总览「最新 6 轮」与 `/metrics` 整表的**单一归属**；已决，**已落地**）

**背景（用户要求「把重复收掉、定一个单一归属」）**：总览 Hero 的「最新 6 轮」表与 `/metrics` 的完整
指标表展示同一批数字。查清后区分两层「重复」：
- **页面层：不是重复。** `docs/dashboard-redesign.md` §3.3（已批准规格）故意同时保留两者，职责不同：
  总览 = 「最新 6 轮」**速览**（全宽、可折叠、主行/eval 双视图、evalA 入队、导出 replay）；
  `/metrics` = **全部 iter 的完整表**（搜索 / 排序 / 列显隐）。删掉总览那份 = 推翻已批准规格里
  的「最新 6 轮指标表：Hero 现有表格原样保留」。
- **代码层：是真重复。** 同一套 15+ 列被**手写了两遍**：`Hero.tsx` 是 15 个 `<th>`（含各自的
  `title` 口径文案）+ 逐格 `<td>` 格式化；`MetricsTable.tsx` 是另一套 `Col<MetricRow>`
  （`label` + `cell` + 排序/显隐）。两套**当前标签一致**，但那是人手抄得仔细的结果，不是结构保证
  —— 改一处漏一处的漂移是时间问题（与 C6「动作反馈 6 处手写」/ C14 同一类缺陷）。

**决定（owner 2026-09-20 拍板，选项 1）**：**保留总览速览，只收「实现重复」。**
- 单一归属 = **列模型**（每列的 `label` / `title` 口径文案 / `num` 对齐 / 值格式化）只留一份在
  `view/`；两个页面都从它取。总览渲染它的「最近 6 行 + 少量列」**投影**，`/metrics` 仍是
  「全量 + 搜索/排序/列显隐」的唯一权威。
- **不**删总览那份表（不推翻 §3.3）、**不**把 DataTable 搬进总览（那要给公共组件加 minimal 模式，
  影响面大于收益）。
- 落地形态（待做）：`view/metric-col-specs.ts`（纯数据，无 JSX：`key/label/title/num/side`）→ `Hero`
  主行表与 eval 表改为按 spec 渲染表头并按 `key` 取值；`MetricsTable` 的 `Col` 改为 `{ ...spec,
  cell }`（保留它自己的排序/显隐/配对逻辑）。验收：两处表头集合由 spec 驱动，且新增一条
  **源文件级闸**（禁止再出现手写的 `胜局耗时`/`承伤/杀` 类表头字面量两份）。

**已落地（2026-09-20）**：
- 新增 `src/web/view/metric-columns.ts`：`METRIC_COLS`（23 列 × `label`/`title`/`num`）+ 两个顺序数组
  （`MAIN_ROW_KEYS` / `EVAL_ROW_KEYS`）+ `colsOf()`。配对四列与过拟合列的 `title` 仍引用
  `view/format.ts` 的既有常量（那份“防两处分化”的先例就是本次扩张的模板）。
- `Hero.tsx`：两张表的表头改由 `colsOf(...).map(colHead)` 生成（文件里只剩 colHead 一处 `<th>` 模板）；
  空态 `colSpan` 也改由模型算 —— **顺手修了一个没人会发现的 bug**：此前手写 `colSpan={15}`，
  而 eval 表实为 16 列，空态那一行一直少跨一格。
- `MetricsTable.tsx`：每个列壳改为 `...colDef('<key>')`，本文件零内联 `label`/`align`/`thTitle`。
- 新用例 `tests/web-metric-columns.test.ts`（11 例）三层：模型完整性 / **源文件级闸**（Hero 只剩
  1 处 `<th>` 模板；MetricsTable 零内联列字段）/ **渲染级闸**（首页主行表表头逐列 = 模型；指标页
  表每个表头都能在模型里找到且口径一字不差；**指标页 eval 模式的列序逐列等于 `EVAL_ROW_KEYS`**
  ——这一条是「两处 = 同一份」的交叉证据）。
- **迁移中的自伤与拦截**：我建模型时漏给 `entropy` 标 `num`，直接把 `/metrics` 的熵列从右对齐
  改成左对齐；被新用例的数字列断言拦住。另有两处是**测试自己的错**（这也是值得记的）：`<th([^>]*)>`
  会先匹配到 `<thead>`（断言全错位），以及「零 `<th>`」的源文件闸把我自己的注释也算进去了。
  教训：结构类断言要么看语义（`key`/顺序），要么就得让正则真的只匹配目标标签。

**两处口径变更（有意统一，非意外）**：① `熵` 列在指标页原标 `entropy`，现统一为 `熵`（与另一侧的
中文列名一致）；② `承伤/杀` 的 hover 口径两处原本略有出入（总览多一句「越小越会周旋」），现两边
都用更完整的那一句。

**证据**：**878 pass / 0 fail**（92 文件；本次前 867）· `typecheck` ✓ · `oxlint` 0/0 · `oxfmt` clean ·
三份 bundle 绿。

### §2026-09-20-dashboard-shell-routing — P3d 续（`LogNavCard` 下线：日志入口的单一归属）

**背景**：P0 遗留 ③ —— 总览底部的「组件日志入口全集」面板（`LogNavCard`）与组件卡行内的
「≡ 日志」链接职责重叠，定案留给了 P3。

**决定：下线 `LogNavCard`**。判据不是「页面太挤」，而是**同一语义两个入口**：
1. 组件卡行内已有指向 `/log/<key>` 的链接，同一页再列一遍同一组入口 = 一语义两入口。
2. 它那句「日志页独立轮询（follow 2s / 关 4s），上滚读历史不被拉回」描述的是**日志页自己的行为**，
   写在总览页本属错位——已并入组件卡「≡ 日志」的 `title`（入口与它的说明住同一处）。
3. **「全组件」并不由它承担**：日志页内自带 `<nav class="tc-logtool__nav" aria-label="组件">`
   的逐组件 chips，从侧栏「日志」进去即可切任意组件 ⇒ 下线不丢任何路径。
连带下线 `.tc-preset` / `.tc-preset--on` / `a.tc-preset`（唯一消费者就是它），CSS 里留一条注释
记明去向，免得日后被当成悬空规则重加。

**新发现（写在这里是因为它决定闸的形态）**：组件卡行内的日志链接是**条件渲染**的——
`exited && error` 走 ⚠ 入口（也指向 `/log/<key>`）、`running` 走 ≡ 入口、`stopped` **两个都不渲染**。
所以「行内入口覆盖全部状态」是假的，**真正的兜底是侧栏「日志」+ 日志页组件导航**。

**能力保全闸（此前零覆盖）**：面板下线前，本仓**没有任何断言**盯着「每张组件卡能去自己的日志页」
——链接再被删掉也不会有测试变红，最后一条路径会默默消失。新闸分两层：
- **渲染级**：fixture 中「退出且有错」的组件的 ⚠ `href` 按 key 指向自己的 `/log/<key>`；
  且侧栏「日志」入口在场（一个进程都没跑时它是**唯一**入口）。
- **源文件级**：`ComponentCards.tsx` 里 `href={logHref}` **恰好 2 处**（exited ⚠ + running ≡），
  任一支被拆掉即红。
- **日志页内组件导航（真正的全集载体）也要逐个断言**：`web-ssr-log-page.test.ts` 此前只查
  `toContain('/log/trainingLoop')` **一个链接**——nav 退化成一个 chip、或某组件被漏掉，它照样绿。
  已改为「逐组件断言 + `tc-lognav` 计数恰好等于 `state.components.length`」，并加一条**前提闸**
  （组件数 > 0），免得两者同时为 0 时退回永真。

> 初版闸写成 `expect(dom).toContain('aria-label="日志 ')`，**红了**——因为 fixture 里没有任何
> `isRunning` 的组件。这次红灯不是噪声，它暴露的正是上面那条「条件渲染」事实，闸据此才拆成两层。

**证据**：**878 pass / 0 fail**（93 文件）· `typecheck` ✓ · `oxlint` 0/0 · `oxfmt` clean ·
三份 bundle 绿（app gzip **76,297 B**，本次 −224 B / log 17,386 B / eval 22,377 B）。

---

### §2026-09-20-dashboard-shell-routing — P4a 续（字号阶梯单一化 + 内联样式清零 + 样式纪律闸）

**背景**：P4 视觉精修的 DoD 有两条硬口径——「正文 ≥ 13.5px；数字列 `tabular-nums`」与
「无 tsx 内色值字面量；无 `style={{ margin/gap }}` 类布局内联」。计划里的底数（「10.5px ×7、11px ×1」
/「31 处内联」）只数了 `theme.css` 与对象式内联，**实测差一个数量级**。

**决定 1：字号阶梯 = `--fs-*` 唯一一份，旧别名 `--fs-1..--fs-5` 彻底删除。**
- 实测 79 处消费者在用旧别名，新阶梯只有 20 处——所以这个阶段的**主体不是「替换字号」，是「迁消费者」**。
- 阶梯：`xs 11 / sm 12 / base 13.5 / md 15 / lg 18 / xl 24 / 2xl 30`。119 条 `font-size` 声明
  **全部**改取 `var(--fs-*)`（零字面量 px）。
- **「正文 ≥ 13.5px」的判定口径写死在此**，免得下一个人重新争：`body` / 表格 `td` / 按钮 /
  输入框 / 开关 / 横幅 = `--fs-base`（13.5px，旧基线 11.5–12.5px 已抬到可读线）。
  留在 11px（15 条：胶囊/徽标/kicker/脚注）与 12px（63 条：标签、表头 `th`、说明文字、小号按钮）
  的均**非正文**，逐个判过；表头小于单元格是有意的（标签在数据之上）。

**决定 2：内联布局 style 只允许「计算值」，其余进 CSS 类。**
- 实测 **80 处**（45 对象式 + 30 `style={常量}` 式 + 5 字符串式 `style="…"`），不是 31。
- 唯一保留：`TrendChart` 的 3 处——图形 `height`、提示框按 x 比例 `left`。**SVG 坐标系运行时
  才知道，写不成静态类名**；这是「计算值」的判据，不是「这文件特殊」。
- `data-*` 常量式内联（`style={TH}`）与字符串式内联全部清零。

**决定 3：新建源文件级纪律闸 `dashboard/tests/web-style-discipline.test.ts`（11 例）。**
这是本仓库**第一个**盯「样式纪律」的测试——上面两条都是人手一次性扫全量做出来的，
而**任何渲染级断言都不会因此变红**（样式表被内联进 SSR，裸类名断言恒真）。三组：
1. 字号：阶梯定义在场（前提）· 每条 `font-size` 必带 `var(--fs-` · 档位严格递增 · 旧别名
   定义与消费者均不得复活。
2. 内联：除 `TrendChart` 的 **3 处**（写死次数）外 `style=` 为 0 · 无字符串式内联 ·
   豁免处确实是计算值（`height: '12px'` 这类能写成类的要红）。
3. 色值：十六进制字面量只允许两个文件并限次数（`render.tsx` 店标 SVG ×8、`TrendChart`
   SVG 白描边 + `var(--eval-line, #…)` fallback ×2）· 字符串里的 CSS 颜色（`color: #…` /
   `rgba(…)`）一律不许——**豁免只豁免 SVG 呈现属性**。

**为何用「文件 + 次数的白名单」而不是「全绿」**：这两个豁免是真的（店标配色不跟主题走；SVG 标记
要白描边），一律禁止只能靠把真豁免也改坏来满足。写死次数让**第 4 处/第 3 处成为一次显式决定**，
而不是顺手加一个。

> **闸验证过会红**：落盘后把 `font-size: 11px` 与一个 `style={{ marginTop: 8 }}` 注回去跑，
> 两条分别 `(fail)`，随后恢复（残留计数 0）。前几轮吃过「闸写错但全绿」，这次先坏后好。
>
> 两个正则坑一并记下（下一个写同类闸的人会撞上）：
> ① 三位色值正则会把 HTML 数字实体 `it&#123;N&#125;` 里的 `&#123` 当成 `#123`（假阳）——需 `(?<!&)`；
> ② `font-size` 断言必须只匹配**声明**（`font-size:` 到分号），全文找名字会把自己的注释判红。

**证据**：**889 pass / 0 fail**（94 文件；P4a 前 878 / 93）· `typecheck` ✓ · `oxlint` 0/0 ·
`oxfmt` clean · 三份 bundle 绿（app gzip 75,877 B · log 17,386 B · eval 22,377 B；预算 150 KB）。
**未做**（P4 余下）：三档响应式实测、空态四态审计、`?` 帮助与快捷键、README 目录树段落。

---

### §2026-09-20-course-enable-marker-and-training-pills（2026-09-20，用户报障 + 用户指令：课程开训必须手动开；在训课程显示为 pill）

**背景（上一条落盘当天就撞上的两个洞）**：

```
启动trainingloop 成功后，界面显示一堆课程正在训练！！！ 课程开训需要用户手动开启！！！
正在训练：c6-chip、remote-smoke、x1-rebirth、…（21 门）
```

- **① 课程表判据错了**：共享 trainer 是**发现式**的（扫 `<traj-root>/*/training_log.jsonl`），tmp/ 下堆着
  几十门历史课的账本 ⇒ 进程一起就把它们**全部**拉进训练；hub 同理（`_course_dir_live` 只看
  `remote-jobs/` 存在且新鲜）⇒ 残留的 pending job 还会被继续派给真 GPU worker（白烧租约）。
- **② 顶部没有「哪几门在训」的样子**：旧形状把其余在训课程堆成一串文字（`正在训练：a、b、c`）
  ——读不出各自进度，也没有停课入口（停课挂在「当前查看的那门课」的按钮上）。

**用户指令（原文）**：「课程开训需要用户手动开启」·「顶部课程 select 选择某课程，点击「训练」按键；
正在训练的所有课程，都在顶部显示为一个 pill，概览显示 it 数和状态（参考节点 pill），有停止按键，
点击 pill 后切换显示其趋势图和指标表，并高亮 pill；点击停止按键后，停止课程，从顶部区域移除」。

**定案**：

1. **开课 = 一个显式标记文件**：`<traj-root>/<课>/training-enabled.txt`（`common/protocol.py::COURSE_ENABLE_MARKER`，
   控制台「开课」写 /「停课」删）。训练侧（`trainer/loop_plan.enabled_courses` → `loop_serve` 发现模式、
   `trainer/run_rl_cluster.py --json` 只读课程表）与 hub（`_course_dir_live`）的判据统一改成
   **账本 ∧ 开课标记**；`discover_courses`（盘上跑过哪些课）**保持不变** —— 课程下拉仍要能选历史课。
   照落点选目录内的独立文件（而不是共享 JSON）：一个判据、一处位置，开/停各是一次文件操作
   （无读-改-写竞态），控制台重启不丢「哪几门开着」，且它同时是**证据**（写入了开课时刻）。
2. **控制台的服务端事实同源**：`/api/state` 的 `trainingCourses` 改成**已开课课程**（标记扫描），
   与 `courseLifecycle.enabled` 同一表达式——它同时供课程 select 的 🔥 标记、在训 pill 行、
   `CourseOverview` 的「在训」列与「触发门禁」开关的可见性（一处算，四处用）。旧口径
   （「共享 trainer 在跑 ∧ 队列未收官」）回答的是另一个问题：进程没跑时已开课的课会从顶部消失。
3. **顶部形状**：课程 select + **「训练」按键**（弹 `OpenCourseModal` 收课程级选项：训练模式 /
   rollout 位置 / 降级本机；已在课程表时再点 = 按当前选项重写旋钮并重置 hub 模式）+ **在训 pill 行**
   （顶栏正下方，与节点 pill 同一套视觉语言）：每门课一个 pill = 状态点 + 课名 + `it<N>`（账本指针，
   不是已结算轮数）+ 一句状态（采集中 / 等回传 / 推进中 / 空闲 / 待进程 / 已暂停 / 已收官 / 已中止 /
   视图不可用）+ ■ 停课。**点 pill 切查看目标**（Hero 趋势 + 抽屉指标表随查看课程走）并高亮；
   ■ 停课走 `stopCourse` 且**显式带课程名**（不走「当前查看课程」兜底——点 A 课的 ■ 必须停 A），
   服务端下一拍 stamp 里不再有它 ⇒ pill 自行消失（**不做本地乐观删除**：队列/账本一个字没动这件事
   只能由服务端事实说话）。没有在训课程时整行不渲染（空行会被读成「有东西没加载出来」）。
4. **停课 = 删除开课标记** + 暂停意图 + 该课 hub 置 offline（仍是**非破坏**：队列/账本/课程表不动，
   恢复走开课）。这是上一条停课语义的**必需补充**：只写暂停意图而不删标记，发现式的训练进程
   下一拍又会把这门课拉起来。
   ★ 2026-10-02（用户口径）：停课顺手**清残留**——`courses.<课>.rollout_src='local'`（缺省档；
   开课弹窗默认档会原值直写）删掉，清空的课程节点整条删（`stack/course-knobs.ts::pruneStoppedCourseConfig`）；
   显式 `node`/`auto`/`run` 与任何训练语义键一个字不动。存量（不只停课那一门）的同一条分档由
   `pruneNoiseCourses` 一次性扫全库（同日第二刀实跑 92 项；含无读者旧键 `kickstart_burn`/`paired_kill`，
   见 `docs/nn/engineering.md` §60）。

**备选与否决**：

- **判据用「控制台自己记一份在训名单」**（`console-state.json` 里加 `enabledCourses`）——否：训练侧与 hub
  必须知道同一件事，而它们读不到控制台的状态文件 ⇒ 只能各记一份（正是「一启动 21 门课」的成因）；
  盘上的标记是三方（trainer / hub / 控制台）都能读到的那一份。
- **判据用「有没有账本 mtime 新鲜」**——否：历史课目录随时因为动过账本而变新鲜，正是最贵的那类误派
  （真 GPU worker 白烧租约）；且 freshness 是滑动的，操作员意图（开/停）会被时间悄悄改写。
- **停课 = 删账本 / 改课程文件**——否（同上一条：阅读面连带消失、历史归零）。
- **在训 pill 行的数据源用 python 的 `trainer/run_rl_cluster.py --json` 一门定生死**——否：它要起子进程（10s TTL），
  读失败时 pill 会整行消失——**停课入口不能因观测面坏了就消失**。故 pill 的全集来自服务端 stamp 的
  标记扫描（纯 fs），it/状态来自队列行（读面不可用时它才降级为「视图不可用」，pill 仍在、仍可停）。
- **pill 上只给状态点不给 it 数**——否：多课程并行时操作员第一眼要看的就是「各自跑到第几轮」
  （用户原话「概览显示 it 数和状态（参考节点 pill）」）。
- **点 pill 时也把 localStorage/服务端操作员课程一并改掉**——否：那会把「看哪门课」变成持久副作用
  （切一下看一眼就把动作目标换掉了）；`selectCourse` 本来就是「本浏览器查看 + 本机同步操作员课程」
  的既有语义，pill 复用它。

**违反后果**：把开课标记退回「有账本」⇒ 一次「启动服务进程」就把 tmp/ 下全部历史课拉起来跑（并让 hub
继续派残留 job）；停课不删标记 ⇒ 点到「停课」后课程自己又回来（比没有停课更坏：操作员会以为停不掉）；
在训名单在 TS 里按进程存活重算 ⇒ 进程一停已开课的课程全从顶部消失（开课与进程是两件事）。

5. **「空课程表」必须回契约形状**：默认表 = 已开课的课，而开课是显式动作 ⇒「一门课都没开」是启动后的
   **第一种状态**。只读入口 `trainer/run_rl_cluster.py --json` 的空表分支原本回一行人话，而控制台是直接
   `JSON.parse` 这段 stdout（`server/api/loop-queue.ts`）⇒ 在默认状态下常年报「输出不可解析」的红错。
   定案：空表也回 `{"courses": [], "pools": {...}}`（形状在所有分支一致；池容量是进程事实，与有没有课无关）。

**落地**：`nn-training/common/protocol.py`（`COURSE_ENABLE_MARKER`）· `nn-training/trainer/loop_plan.py`
（`course_enabled` / `enabled_courses`）· `nn-training/trainer/loop_serve.py`（发现模式两处扫描）·
`nn-training/trainer/run_rl_cluster.py`（只读课程表）· `nn-training/hub/server.py`（`_course_dir_live`）·
`dashboard/src/server/actions/course-lifecycle.ts`（标记写/删）· `dashboard/src/server/api/state-view.ts`
（`trainingCourses` = 已开课）· `dashboard/src/web/view/loop-queue.ts`（`coursePills` 纯函数）·
`dashboard/src/web/app/panels/TrainingPills.tsx`（新）· `dashboard/src/web/app/app.tsx`（顶部形状）·
`dashboard/src/web/theme.css`（`.tc-tpills` / `.tc-tpill`）。

**回归**：`nn-training/tests/trainer/test_loop_plan_waiting.py`（+2 例：空课程表的 `--json` 形状 · 默认课程表 = 已开课）·
`dashboard/tests/training-pills.test.ts`（新，14 例：pill 推导四态 + 确定性事实优先 +
「待进程」/「视图不可用」不编造 · `trainingCourses` = 标记而非账本 · SSR 上屏/高亮/BC 徽标/停课键/
空行不渲染/顶栏只有「训练」）· `course-lifecycle.test.ts`（+2 例：开课写标记、停课删标记、可逆）·
`web-ssr-readonly.test.ts`（旧 `tc-training-tag` 用例改写为「select 标记 + pill 行」）·
nn python：`test_multi_course_hub.py`（`_enable` 助手 + 新回归「没开过课的目录不进课程表」）·
`test_serve_wiring.py` / `test_offline_task_pack.py` / `test_worker_offline_cap.py`（造课目录的助手补写标记
——它们钉的是各自那件事，不是「没标记也能被发现」）。

**gate**：dashboard **752 pass / 0 fail** + `tsc --noEmit` + oxlint 0 warning + 三份 bundle 构建通过
（app 296114B / gzip 69219B）；根 `bun run check` 绿；nn python 全量 **0 failed**（`bash tools/githook/nn-py-safe.sh`）。

---

### §2026-09-20-console-decision-log（2026-09-20，用户指令：控制台的启/停/重启/判死要写日志文件）

**背景**：上一节那条「同窗口 hub 停服」的复盘最后一公里——hub 被**人工**停掉后，盘上的证据
（组件日志 + 账本 + console-state）只能显示「日志断在半分钟前」「账本条目没了」「没有意外退出
标记」，**分不出**「人工停的」与「自己死的」，只能反过来去问操作员。根因不是「没写日志」：
`core/log.ts` 早就是 stdout + 文件双写，但

1. **控制台从没 arm 它**——只有 `launch/cli.ts`（一次性 python 启动）调 `initLog(tag)`；
   `bun run dashboard` 走的是 `server/server.ts::main`，`logFile` 恒为空串；
2. 监督器 / 启动对账 / 请求异常的判决用**裸 `console.*`**，连双写都绕过；
3. **动作结果不落任何盘**——「谁在何时点了停/启/开课」只存在于 UI 回执与终端滚屏。

**决定**：

* `core/log.ts`：新增 `initConsoleLog()`——稳定文件名 `tmp/training-start/console.log`，
  每次启动追加一行会话头 `=== console session <ISO> pid=N ===`，启动时超过 8MB 轮转一代
  `.1`，任何 IO 失败 best-effort 不抛（**日志写不进绝不能搞停控制台**）；新增 `error()`
  （stderr + 文件，与 log/warn/fail/info/ok 同规）。路径走 `paths.consoleLogPath()`
  （惰性；`BCITY_CONSOLE_LOG` 可重定向，单测不污染仓根 tmp/）。
* `server/server.ts::main`：在**任何决策之前** arm，并把路径打进启动横幅（不然没人知道去哪看）。
* `server/api/route.ts`：唯一动作出口 `routeAction` 拆成 `dispatchAction` + 统一落盘——
  **每个动作结果一行**（`[action] stop hubServer → ok (HTTP 200): …`，失败走 `warn` 带 ⚠️），
  纯读接口 `getGateHaltMode` 排除（高频回读不是决策）。
* 决策站点（`server.ts` / `exit-watchdog.ts` / `stack/hub.ts` / `route.ts` / `actions/stop.ts`）
  不再有裸 `console.*`（接线门禁钉着）。

**备选与否决**：

* **每次会话一个新文件**（沿用 `initLog(tag)`）——否：操作员要的是「一个固定路径能翻到全部
  决策」；会话边界用会话头表达，不必用文件名，顺带避免了百来个 `console-<ts>.log` 堆积。
* **让操作员自己重定向 stdout（`bun run dashboard > x.log`）**——否：默认没人重定向
  （2026-09-20 的现场就是这样），而且终端滚屏一关就没了。
* **只记组件动作（start/stop/restart），不记其它 POST**——否：同一出口记全部才不漏
  （「谁把课程切走了」「谁改了节点并发」同属决策），成本是一行/点击；只把纯读接口排除。
* **引第三方日志库（分级/滚动）**——否（MANIFEST §14 零依赖精神）：`appendFileSync` + 一次
  启动轮转足够，且行为可读。
* **把日志按组件分文件**——否：决策的因果链跨越组件（「停 hub」→「trainer 等不到结果」），
  一份按时间排的流水才能看出因果。

**gate**：dashboard **785 pass / 0 fail**（新增 `console-decision-log.test.ts` 24 例：会话头 /
追加不截断 / 阈值轮转 / 写不进不炸 / 路径惰性；接线门禁：决策站点无裸 `console.*`、`route.ts`
唯一出口且结果落盘、`initConsoleLog` 早于 `startSupervisor` 调用、真动作的结果落盘）·
`tsc --noEmit` · oxlint 0 warning · 真盘探针确认默认路径可写、会话头与两级行如期落盘。

---

### §2026-09-20-node-health-by-completed-round-contrib（2026-09-20，用户指令：节点 pill 的贡献数取上一轮**完成**值，健康度按「贡献 vs 并发」重定义）

**背景**：节点 pill 行有两处口径都不对：

1. **贡献数取的是进行中那一轮**——对齐基准 `globalMaxIt` = meta 里所有节点成功结算的**最大 it**。
   轮次是**逐局结算**的，进行中那一轮的行一直在变多：先交活的节点数字漂亮、还没轮到的显示 0
   （看着像掉线，而机器完全健康）。
2. **健康度取的是 ping**——1.5s `/v1/ping` 超时 ⇒ 标「慢 / 离线」。ping 只是**可达性**；
   「上一轮到底交没交活」才是节点可用性的直接事实。

**决定**：

* **对齐基准轮 = 最近已完成轮**：完成水位 = 同一训练流目录 `training_log.jsonl` 里最后一个
  `iteration` 事件（训练循环在轮末写，正好是「这一轮账已结清」的判据）。只认 `iteration`——
  hub 追加的 `job_completed` 也带 `it`，照它取会读出「还没跑完的那一轮」
  （`latestIterFromLedgerTail` 的既有口径）。
  安全阀：水位缺失 / 为负 / **在 meta 里没有任何行**（账本与 meta 不同步）⇒ 退化为 meta 最大 it
  （旧口径）；硬用水位会把**全员**算成 0 贡献，那比退化口径糟得多。
* **健康度 = 纯函数 `nodeHealth(贡献, 并发)`**：贡献 0（或无池数据 `-1`）⇒ 离线；`≥ 并发` ⇒ 健康；
  其间 ⇒ 缓慢。pill 行据此三桶（健康 / 缓慢 / 离线，缓慢与离线仍不折叠），**ping 出局**
  （`NodeView.slow` 保留给 API / 节点统计表，pill 不再消费）。
* **local（本机直跑）同口径**——它也是一个 rollout 执行面；`rl.local_slots = 0`（直跑未启用）时
  并入「停用」折叠桶（不再占行内位置）。槽位数仍恒出（§361⑤ 的展示契约不回退）。
* **并发数前的 `✓` 去掉**（它把「并发数」误读成「在线数」）：并发数恒出，状态词另起一格
  （`a95 2 缓慢 | 1`）——判据的两个数当场可核对；「停用」仍顶替数字列。

**备选与否决**：

* **用「meta 最大 it − 1」当完成轮**——否：轮次不一定连续（换流 / 重跑 / BC 与 RL 交错），
  减一可能落在没有行的轮 ⇒ 全员 0 贡献。
* **时间静默判完成**（最近 N 秒无新行 ⇒ 该轮算完成）——否：阈值是猜的，且慢节点会把
  「还在跑」读成「已完成」。
* **按 mode 各取完成水位**（rollout / eval 分开）——否：eval 没有自己的完成事件（它与 PPO 重叠，
  行会在 `iteration` 之后继续落），分开只会做出一个「更精确但同样在漂」的水位；同基准轮下
  eval 的尾行会在下一次刷新自然补全。
* **ping 参与判定**（如「贡献 0 但 ping 通 ⇒ 慢」）——否：那正是本次要消除的混淆
  （ping 通而零贡献的节点是真没在产出）。
* **健康节点写字「健康」**——否：绿点 + 并发数已经表达；字只留给异常态（缓慢 / 离线）。
* **给停用行做减法（隐掉贡献数 / 并发数）**——否：重设计后的行是「同一形状、同一位置」
  （`StatusRow` 原语），停用行仍出值列「停用」+ 元信息「上轮 N」；数字是事实，判断由
  色 / 形 / 词给出——把数字藏掉反而让「它上轮还在贡献」这条信息消失。

**违反后果**：回到「按最大 it 取对齐基准」⇒ 每轮开头那几十秒健康节点集体显示 0，
操作员去查一台没问题的机器；用 ping 判健康 ⇒ 算力受限 / 网络抖动的节点被反复标红、
而真正零贡献的节点因 ping 通而看起来正常（本次的起因）；用 `readLogTail`（**展示**口径，
500 字符截断）读账本 ⇒ `iteration` 单行 >1.2KB，JSON 不可解析 ⇒ 完成水位与总览「轮次」列恒为空。

**顺带修掉的（同一根因）**：`readLogTail` 的 500 字符截断被误用在机器解析上 ⇒ `courseIter`
对**每一门课**都返回 null（总览「轮次」列恒显 `—`；x20-steady / c6-chip 实测）。新增
`readLedgerTail`（不截断）并把 `courseIter` 切过去；`readLogTail` 加 `maxLineLen` 参数
（默认 500 保持展示行为不变）。

**落地**：`core/paths.ts`（`tmpPoolDir()` + `BCITY_POOL_DIR`——完成水位要用**真目录树 + 真账本**
才能验，夹具写进仓根 tmp/ 会被真实训练流淹没、也会反向污染别的用例的活跃流判定）·
`server/pool-history.ts`（`lastCompletedIter` / `pickBaseIter` + 对齐基准换水位）·
`server/api/logs.ts`（`readLogTail(maxLineLen)` + `readLedgerTail`）· `server/api/overview.ts`
（`courseIter` 走 `readLedgerTail`）· `server/api/snapshot-cache.ts`（池历史**聚合一次**——
此前同一份数 MB meta 冷算两遍：慢节点判定一遍、贡献数一遍）· `web/view/console-types.ts`
（`nodeHealth` 纯函数，客户端安全）· `web/app/panels/NodePills.tsx`（三桶 + 去 ✓ + local 折叠 +
贡献数上非健康 pill）· `web/app/panels/NodeStats.tsx`（陈旧节点 tooltip 与新基准对齐）·
`web/theme.css`（`.tc-npill__state`）。回归：`tests/web-app-nodepills.test.ts`（14 例，改写为
贡献口径 + 三态 + local 折叠 + 无 ✓）· `tests/server-pool-history.test.ts`（+5 例：完成水位 e2e、
无账本退化、安全阀、只认 iteration、`pickBaseIter`）· `tests/server-api-logs.test.ts`
（+1 例：长行不截断）。**gate**：dashboard **808 pass / 0 fail** · `tsc --noEmit` ·
oxlint 0 warning · 三份 bundle 构建通过 · 根 `bun run check` 绿。

---

### §2026-09-20-merge-origin-goal-nn — 合并 `origin/goal-nn`：在训 pill 行 × 控制台重设计（IA 相撞的裁决）

**背景**：本地 6 个重设计提交（P0…P4a，`2450301`…`5898936`）与 `origin/goal-nn` 的 7 个提交在
`f883afb` 分叉。远端那条线**也动了 dashboard**——「课程开训改为显式开课」（进程与课程解耦）、
「在训课程 pill 并入顶栏行」——但它们做在**被 P0 重写掉的老 `app.tsx`** 上（抽屉 + 顶栏居中课程
select）。因此这不是文本冲突，是**两个版本的 IA 相撞**：11 个冲突块 / 5 个文件里，有 4 块是布局与
归属之争，不是标点之争。

**总则（先定后裁）**：**重设计的 IA 胜**（它是已批准的规格 `docs/dashboard-redesign.md`）；
远端的**功能与语义原样保留、重新安放到新 IA 里**。不推翻重设计去迁就旧布局，也不因布局不同
丢掉远端功能。理由：规格是 P0 就定下的、已落地 8 个阶段的骨架；远端那 7 个提交是**功能**提交，
它们的价值在行为（开课/停课、pill 的 it 与状态），不在那个具体容器。

**逐项裁决**：

| 面 | 裁决 | 为什么 |
|---|---|---|
| `app.tsx` | 取我方（新外壳）为底，移植远端 handler/state（`openCourseModal`、`handleOpenCourse`/`handleStopCourse`、`courseLifecycle`、`trainerRunning`），`handleLaunch` 瘦身（课程级旋钮不再随启动走） | 新外壳是 8 个阶段的骨架，不可回退；远的 handler 是纯行为，可平移 |
| 在训 pill 行 | 进**顶栏**：有在训课时它替代「在训 n/N」裸计数 chip | 「同一事实只上屏一次」——pill 是那个计数的明细版（本仓 P3d 下线 `LogNavCard` 同一判据） |
| 开课键（「训练」） | 进**侧栏**，紧贴课程选择器 | 它作用的对象就是选中的那门课（课程级动作跟主语走）；两侧各自保持「一屏一问」 |
| 停课 | 只在 pill 上 | 与远端一致；一个键同时做「开这门/停这门」在两门课并存时语义不明 |
| 「还有在训：a、b」串行标签 | **下线**，`.tc-training-tag` 样式随之删 | 被 pill 行取代（远端已删，取远端；我方的重命名随之作废） |
| select 的 `（正在训练）` | 改 `（已开课）` | `trainingCourses` 的语义 2026-09-20 已改为**开课标记**（与进程是否在跑正交） |
| `trainingCourses` 取值 | 取远端 `stateView.trainingCourses ?? []`，**删我方「trainer 在跑就当作这门课在训」的回退** | 该回退会给从未开课的课挂上 pill，而 pill 的停课键会真去停它 |
| `TrainLaunchModal` | 取远端拆分（训练模式/rollout 移入开课弹窗），叠我方 P4a 的内联样式纪律 | 两件都对：拆分是功能，`tc-mt-0` 是纪律 |
| `theme.css` 那块 | 取远端删除（串行标签样式） | 见上 |
| `server.ts` | 两边 import 取**并集** | 各自新增（我方 `pageForPath` 路由 / 远端 `ProcSpec`+`RegistryEntry`） |
| 并入库的远端样式 | 旧字号 token 迁到我方阶梯（`--fs-2`→`--fs-sm`、`11px`/`10px`→`--fs-xs`）；`OpenCourseModal` 6 处内联样式改走已有类（`tc-banner--flush`/`tc-mt-0`/`tc-launch__lbl`/`tc-hint`） | 并进来的是 P4a **之前**的字号口径与内联习惯；不迁就会让 `var(--fs-2)` 变成**未定义**（静默丢字号），而纪律闸允许 `--fs-` 前缀，不一定报错 |

**★ 顺手抓到一条假绿（远端测试）**：`training-pills.test.ts` 的「pill 与课程 select 在同一行」
用 `indexOf('tc-topbar__row')` / `tc-topbar__course` 定位——这两个类名合并后**只存在于内联进首帧的
`theme.css` 里**（我们的外壳叫 `tc-side`/`tc-top`），于是它靠**样式表**满足：DOM 完全错位也照样绿。
已改为先切掉 `<head>`，再断言「`tc-side` 内 课程选择器 → 开课键」「`tc-top` 内 pill 行」
（沿用 P3b 起的 `#root` 切片纪律；C15/C16/C18 同款，已记进审计）。

**★ 顺手抓到一条 flake（远端测试）**：`training-pills.test.ts` 的 `courseLifecycle?.enabled`
用的是**不传参**的 `buildStateView()`——`course` 由 `effectiveCourse(state, courses)` **推**出来
（默认 = 最近活跃课），于是结论挂在真实工作目录的残影上；`--parallel` 下同进程其它文件会写真实
`tmp/` 与 `nn-training/*.lock`。实测：**修前 4 跑 2 红**（另带 `server-api-overview` 一条同源假红），
**修后 10 跑 10 绿**（964 用例 / 98 文件）。修法是把课程**钉死**（`buildStateView('c6-chip')`）+ 写明
理由，而不是放宽断言。

**残留风险（已知，本次未处理）**：**12 个测试文件**各自改 `process.env.BCITY_REGISTRY_FILE`，
夹具另改 `BCITY_RL_CONFIG`/`BCITY_CONSOLE_STATE`，而被测模块**调用时才读**这些变量——
`--parallel` 隐含的 `--isolate` 只隔离 global，**不隔离 `process.env`**，同进程其它文件仍会互相盖掉。
旁证：**去掉 `--parallel` 跑同一套会红 30+ 条**（per-file 隔离是这套夹具的前提）。系统性做法是给这些
路径换成显式传参的注入缝（本仓 `releaseTrainerLock` 有先例），**留作后续任务**——不在合并里做这种
跨 12 文件的基建改造。

**门禁（合并后实测）**：dashboard `964 pass / 0 fail`（98 文件，10 连跑全绿）· 根 `bun run check`
`1934 pass / 4 skip / 0 fail` · nn python `1860 passed / 3 skipped` · 三份 bundle 绿
（app gzip **78,006 B** / 日志 17,401 B / eval 22,394 B，预算 150 KB）· oxlint 0/0 · oxfmt clean。

---

---

### §2026-09-20-console-declutter（2026-09-20，用户指令：课程区只列在训课程 / 服务面不显示共享·单例 / 删掉关键指标区）

**背景**：控制台首屏纵向空间被三处「重复或索引式」的内容占掉——课程表里几十门未在训的历史课
把在训的那几行挤出屏幕；服务面每行重复一个「共享/单例」（一族里每行都同一个值）；KPI 条六格是
「索引」型面板（每个数都能在 Hero / 节点行 / 课程表头读到同一个值）。三条一起收。

### ① 课程区只列在训课程

- **判据只有一个出处**：`course-matrix.ts::rowTraining(ov, lq) = ov?.training ?? lq?.training ?? false`
  （与状态列 `matrixStatus` **同一个函数**）。新导出 `isTrainingRow(row)` 供面板筛选——
  「哪几行上屏」与「状态列说什么」漂开就是 bug，两条用例盯着这个双向关系。
- **纯函数层不筛**：`mergeCourseRows` 仍产全集（outer join 不丢课）——计数、悬停点名、页脚
  口径（「谁在等外部 / 读面可不可用」）都靠全集。筛选发生在面板一次，不是两张表。
- **代价（刻意接受，留痕不静默）**：`hub 已注册 · 无进程` 这类「两半事实打架」的行  （合并初衷之一，2026-11-02 起词为 `hub·无进程`）
  不再直接上屏 ⇒ 表头 chip「未在训 N 门未列」，悬停逐门点名 + 各自状态词。这是用**读噪**换
  **信息密度**：操作员要盯的是正在跑的那几门，而历史课在盘上会积到几十门。
- **0 门在训不是「没有课程」**：空态显因（`Empty`），三种原因分开说——「当前没有在训课程」
  （能开课）/「训练侧读面不可用 ⇒ 哪些课在训**不可知**」/「上一拍读失败」；不整块静默消失。
- 副作用（已知，未回退）：`未在训` 状态词与 `STOPPED_TITLE` 在**面板上**已不可达（只有两侧不同步时
  的 `--stopped` 行还看得见）——它们仍由纯函数层用例守着（状态语义不该因为面板筛行而被掏空）。

### ② 服务面逐行不再显示「共享 / 单例」

`scopeBadge()` 删除（`view/component-groups.ts`）+ 面板不再消费 + `theme.css` 的 `.tc-cc__scope*`
整块删。**族归属仍由 `scope` 决定**（`FAMILY_OF_SCOPE` 不动，`componentScope` 对拍用例照旧）——
删的是标签，不是分组判据；「trainer 是共享进程」这件事由族标题 + `FAMILY_META.hint` 承担
（每行重复 N 遍同一句话就是噪声）。回归：`web-component-groups.test.ts` 的「scopeBadge 不再导出 /
面板不再消费 / 样式表无规则」三通道 + `web-components.test.ts` 的渲染体无该 class 断言。

### ③ 「关键指标」区下线（删除，不是隐藏）

`app.tsx` 的 `<KpiStrip>` 下线；`web/components/KpiStrip.tsx` + `web/view/kpi.ts` +
`tests/web-kpi.test.ts` 删除；`theme.css` 的 `.tc-kpi*` 整块（含两个断点覆盖）+ `view/index.ts`
的 re-export 删除。**三条一起查才算钉住**（渲染里没有 / 组件文件不存在 / 样式表无规则）——
只查渲染的话，把面板挂回去只需改一行；而这次是删除：留一个没人用的组件文件与样式块，就是
下一波「照抄一个类名出来」的诱因。

**门禁（实测）**：dashboard `949 pass / 0 fail`（97 文件；删掉的 `web-kpi.test.ts` 原有 35 例）·
`tsc --noEmit` · oxlint **0 warning** · oxfmt clean · 三份 bundle 绿（app 306,847 B / gzip 75,325 B，
预算 150 KB）· 根 `bun run check` 绿（跳过 nn/原生部分：改动全在 `dashboard/**`）。

---

---

### §2026-09-20-topbar-and-family-labels（2026-09-20，用户指令：顶栏去掉页问题/「在训」、pill 靠左；族标题改「服务」）

**背景**：同一轮减肥的第二批（承接 §2026-09-20-console-declutter）。用户扫顶栏从左到右点出的四处：
「总览 现在能不能跑？这轮跑到哪了？」、pill 组前的「在训」、pill 组的水平位置、组件区族标题。

### ① 页问题不上屏（`tc-top__desc` 删除）

顶栏只留 `<h1>{title}</h1>`；`PAGES[].desc`（"一页一个问题"契约）改为**标题悬停**。

**为何不连数据一起删**：`desc` 是非空契约，`web-view-routes.test.ts` 守着（每页都要能一句话说清
它回答什么）；删渲染 = 视觉噪声没了，删数据 = 把那句「这一页是干什么的」也一并丢了。故保留数据、
换载体（悬停）。若日后确认悬停也多余，正确的删除顺序是「数据 + 契约测试 + 悬停」一起（留下没人读的字段
比删错更贵）。四页**统一**处理（不只总览）：同一个元素只给一页去掉，看起来就是坏了。

### ② pill 组前的「在训」标签删除 + ③ 整组靠左

- 标签已删（pill 自带课名/it/状态，组名交给 `aria-label`——它在页面上不可见）。
- 位置：`<Topbar>` 把 `{pills}` 从 `tc-top__right` 里**拿到 head 与 right 之间**——左半「我在看什么」
  （标题 → pill 组），右半「集群现在怎样」（阶段 / 节点 / 刷新 / 更新时间，靠 `margin-left:auto` 贴最右）。
  `.tc-tpills` 的 `flex: 1 1 auto` 保留：靠左 + 向右占位，左侧不再靠 `margin-left:auto` 碰运气。
- 降级形态保住：`!(pills && trainingCount>0) && courseCount>0` 才退回「在训 n/N」裸计数 chip——
  两侧**互斥且穷尽**（这笔一改漏，零门在训时顶栏会什么都不说）。回归：`training-pills.test.ts`
  新增「无 `class="lbl"` + 组在 `tc-top__right` 之先 + 有 `aria-label`」一例（切 `#root` 后再断）。

### ④ 组件区族标题：「服务面 · 单例」→「服务」（「课程面 · 按课程」→「课程」）

理由：逐行「共享/单例」徐章已于上一批删除 ⇒ 全族同值的后缀挂在标题上也开始重复；标题只说**这一族是
什么**，作用域事实下沉到 `FAMILY_META.hint`（「hub / 隧道 / trainer / 本机 worker 各一个进程服务所有课程，
本机 agent 全机一份」）。课程族同理改成「课程」（那族当前无成员、不渲染，但两份标题必须同一口径）。

**真盘只读探针**（真实 state，x20-steady 在训）：顶栏可见文本序 = `总览 | x20-steady it161 采集中 ■ | 节点 3/10 | ⟳ | 更新于 …`；
DOM 序 `head(6768) < tc-tpills(6856) < tc-top__right(7326)`；`class="lbl"` 不在；`服务面 · 单例` 不在、`>服务</span>` 在。

**门禁（实测）**：dashboard `950 pass / 0 fail`（97 文件）· `tsc --noEmit` · oxlint **0 warning** ·
oxfmt clean · 三份 bundle 绿（app 306,461 B / gzip 75,297 B）· 根 `bun run check` 绿。

### 补记（同日，同一轮用户指令的剩下两条）：节点行去「上轮」字样 + 服务族顺序

1. **节点行元信息只剩那个数**（用户：「不需要显示上轮字样，hover 时提示就好」）。`contribText` 从
   `上轮 N` 改成 `N`；释义全部移到 `contribTitle(v)` 悬停里：**数的含义 + 单位 + 缺失语义**
   （「最近完成轮贡献 N 局（rollout + eval 合计；进行中那一轮不计；— = 无池数据）」）。
   **为何删字样而不是删数**：行内状态词（健康/缓慢/离线）已由「贡献 vs 并发」判出，但**交了多少**
   仍是个可区分的事实（缓慢的 6 与 1 是两回事）；行内不再有文字提示 ⇒ 悬停是它唯一的释义载体，
   这句必须自洽完整。真盘（x20-steady）：`self 8 178 · mac 5 65 · a95 7 7 · a97 7 离线 0 · …`——
   零个「上轮」。回归：`web-app-nodepills.test.ts`（+「不得再出现上轮」+ `—` 与 `0` 不得混同）。
2. **服务族顺序 = 用户指令**：`trainingLoop → hubServer → selfNode → cloudflared → localWorker`
   （不再是「谁依赖谁」的推演：这一行最常问「训练在不在跑 / 队列通不通」，trainer 与 hub 提到最前；
   agent / 隧道 / worker 是支撑设施，靠后不档视线）。`component-groups.ts::ORDER.service` 一处改，
   两份用例的顺序数组跟着改（真盘探针：427 < 1201 < 1872 < 2538 < 3487 升序）。

**门禁（改后重跑）**：dashboard `950 pass / 0 fail` · `tsc --noEmit` · oxlint 0 warning · oxfmt clean ·
三份 bundle 绿（app 306,527 B / gzip 75,306 B）· 根 `bun run check` 绿。

---

---

### §2026-09-20-console-naming-and-trend-source — 服务角色名 / 节点行不写字 / 走势数据源档位

**用户指令（同一天追加的一轮）**：① 节点 pill 不显示「缓慢/离线」字样，离线时显示状态描述和判据；
② trainingLoop pill 去掉「dispatch→拉取」描述；③ 顶部趋势图加「全部 / rollout / eval」toggle 切换数据源；
④ 服务显示名换角色名（trainingLoop→管事 / hubServer→门房 / selfNode→采办 / cloudflared→跑腿 /
localWorker→丹徒），hover 提示各服务用途。

### ① 节点行：状态**不写字**（四档一视同仁）

色 + 形（`tc-dot--warn` 菱形 ◆ / `tc-dot--dead` 方 ■）+ 行级 tint（`tc-row--slow`）已经是三重编码，
行里再写一个字只是重复。**行内只剩该行的两个数**（并发 + 最近完成轮贡献），判据一律归悬停
（点 title + 元信息 title）。

**同日修正（用户明确收回）：最初让离线行在行内改写成判据句（`离线：最近完成轮贡献 0 局 < 并发 7` /
`离线：无池数据（还没结算过这一轮）`），用户当场否掉——「行内不写「离线：xxxx」，hover 提示就好」。
所以四档现在完全同规：行内只有数（贡献 `0` / `—`），两个不同的原因（零交活 / 从未结算）只在**悬停**里分开。
真盘校验：可见文本 `self 8 136 · mac 5 76 · a95 7 12 · a97 7 6 · a96 7 0`（零个「离线：/缓慢/上轮」），
悬停 `离线：最近完成轮贡献 0 局 < 并发 7`。**下次改这块的口径：先问「行里要不要字」，默认答案是不要。**

### ② trainer 行：pull 档不出「dispatch→拉取」徽章

没有登记节点是**缺省态**，那两个字不随任何东西变化 ⇒ 常年挂着的徽章只是噪声；非 pull 才是需要
解释的部署决定（东西被推去哪、推通了没有）。`pushBadgeText` → `pushBadge(f): RowBadge | null`
（pull 返回 null），pull 分支的悬停说明一并删（徽章不存在时它是死代码，留着下一个人会当漏了的功能加回来）。
「谁在跑这门课」仍由节点行回答（登记事实 + 健康度）。

### ③ 走势图数据源档位：全部 / rollout / eval

`TrendSource` + `TREND_SOURCE_OPTIONS` + `isTrendSource` 落在 `view/series.ts`（与 `TrendRange` 同规）；
档位与范围并排成一个控制条（`.tc-trendctl`：数据源在左、范围在右——看哪条口径 × 看多少轮，两个独立问题）。
`eval` 档把 eval **升为主序列**：标签换 eval 自己的词、线色改 eval 橙（`TrendChart` 新增 `color` 覆盖并
导出 `COLOR_EVAL` 作该色的**唯一出处**——面板里不得出现第二个色字面量）、`toneOf` 跟着**正在显示的那条**走
（否则切到 eval 档时，rollout 的阈值会去染 eval 的数：一个已经过期的判断）。SSR 首帧恒「全部」
（持久化偏好 hydrate 后恢复，与范围档同套路）⇒ 回归必须**单独渲染 TrendCell** 的三档。
硬规矩：**夹具不能用默认参数**——`cell('eval', win, undefined)` 会静默落到默认值，
「该课没有 eval 数据」这条分支看起来在测其实没测（实测报红才发现）。

### ④ 服务名 = 角色名（key 仍是机器身份）

单一源 = `web/view/component-roles.ts`（`COMPONENT_ROLES` + `componentName` / `componentPurpose` /
`componentHover`），总览组件行、日志页导航、日志页页头**三处同一份词**；行名渲染成
`<b title="管事（trainingLoop）—— 用途">管事</b>`（`StatusRow` 新增 `nameTitle`：点说「此刻状态」、
名字说「它是什么」，两个问题两个悬停）。用例钉住两件易漂的事：**键集与 `core/types.Component` 逐字相同**
（漏一个 = 那个服务在页面上露出 `hubServer`）、**用途里必须有 key**（悬停是 key 在上屏面的唯一落脚处）。

**没有改 `COMPONENT_LABELS`**（服务端的长技术名）。它喂的是 flash 消息、exit-watchdog 记的
`TrainingLoop (trainer)[<课>]`（`exit-watchdog.test.ts` 直接断言这个格式）与账本流——那些地方要的是
**对账用的精确名**，跟着改会把日志格式与一批用例一起动。代价已记录：动作结果文本里的服务名仍是技术名；
若日后要统一，改的是 `labels.ts` 一处 + 那条格式用例，而不是在 UI 侧再插一张表。

**门禁（实测）**：dashboard `964 pass / 0 fail`（99 文件）· `tsc --noEmit` · oxlint 0 warning · oxfmt clean ·
三份 bundle 绿（app 310,028 B / gzip 76,386 B）。

---

---

### §2026-09-20-preact-svg-attribute-spelling — 趋势图面积块变黑：Preact 客户端不归一 SVG 属性名

**用户报告**：从「指标」页切回「总览」，趋势线与横轴之间的**面积块显示为黑色**；**硬刷新后恢复**。

### 根因（两层，缺一不成立）

1. **属性名写成了 camelCase**：`TrendChart` 里是 `<stop stopColor=… stopOpacity=…>`、`strokeWidth`、
   `textAnchor`、`fillOpacity` 等 —— 这是 React 习惯。
2. **Preact 两条路径对属性名的处理不一致**（实测读 `node_modules/preact/dist/preact.mjs`）：
   - `preact-render-to-string`（SSR）把 camelCase **归一**成真 SVG 拼法（`stopColor` → `stop-color`）；
   - 客户端 diff 在 SVG 命名空间下只做 `l.replace(/xlink(H|:h)/,'h').replace(/sName$/,'s')`，
     其余 **原样 `setAttribute(l, u)`** ⇒ `stopColor` 是个 SVG 不认识的属性 ⇒ 被忽略 ⇒
     `stop-color` 回默认值 **黑**（而 `stopOpacity` 同理丢失 ⇒ 不透明）。两块 stop 都黑 ⇒ 整个面积黑。

这正好解释「为什么只在切页后出现」：切页 = Hero **卸载重挂** = 这些元素由客户端新建（拿到错误属性）；
硬刷新 = 浏览器用的就是 SSR 那份**正确**的属性（hydrate 时 diff 只再叠一个无效属性，不影响已有的）。
**所以渲染级断言永远抓不到它**（SSR 字符串看起来一模一样），只能靠源码级闸。

### 修法（两处，都在 TrendChart）

1. **属性名一律用 SVG 自己的拼法**：短横线的写短横线（`stop-color` / `stop-opacity` / `stroke-width` /
   `stroke-linejoin` / `stroke-linecap` / `stroke-dasharray` / `fill-opacity` / `text-anchor` / `font-size`）；
   本身就是 camelCase 的保持 camelCase（`viewBox` / `preserveAspectRatio` / `gradientUnits`）——
   后者写短横线反而错（SSR 也不转它们）。
2. **顺手把面积渐变改成 `gradientUnits="userSpaceOnUse"` + 用户坐标系的 y1/y2**：原 `objectBoundingBox`
   依赖**面积路径的包围盒**，而包围盒退化（恒定序列 ⇒ 面积零高）时浏览器也会画成黑色；
   训练曲线里「平坦的一段」很常见，这是第二颗同类地雷。

### 回归闸（两条，都在现有文件里）

- **源码级**：`tests/web-style-discipline.test.ts` 新增一组 —— 扫 src/web 下全部 `.tsx`（去注释后），
  禁 18 个「SVG 里本来是短横线」的 camelCase 写法（匹配形状 = JSX 属性赋值 `name=`，避免误报
  `AXIS_FONT.fontSize`）；含**自测**（正则对阳性/阴性样本各断言一次），防止闸写成永真。
  已反向验证：故意把 `stop-color` 改回 `stopColor` ⇒ 该组立刻报红。
- **渲染级**：hero 用例断言每个 `fill="url(#id)"` 都指向同一次渲染里存在的 `id`，且全部用
  `gradientUnits="userSpaceOnUse"`（没有 `objectBoundingBox`）。

**门禁（实测）**：改动文件各自的用例全绿（`web-style-discipline`、`web-view-trend-range`、
`web-hero-trend-source`、`web-app-nodepills`）· `tsc --noEmit` · oxlint 0 warning · oxfmt clean ·
三份 bundle 绿（app 310,051 B / gzip 76,424 B）。
全量套件当时有 11 例红——**全部是工作区环境**，与本改动无关（已逐条归因）：
① `nn-training/rl-config.json` 在 21:59:05 被写入一行 `"concurrency": 4,export HUB_TOKEN='<hub token>'`
（人手粘贴事故）⇒ 文件不再是合法 JSON ⇒ 10 例读真配置的用例抛 `JSON Parse error`；
② `web-ssr-readonly` 断言「空坞不出现」，而真状态此刻带一条 loop-complete 告警（21:55:03 正常收官）
⇒ 坞里真的有东西 —— 这条用例本身就挂在**活状态**上（只有零告警时才成立）。**真盘只读探针**（真实 state）：五行角色名 + 各自用途悬停
（`管事（trainingLoop）—— 训练循环本体…` …）；节点区可见文本零「上轮 / 缓慢」字样（仅离线判据句）；
控制条 `走势数据源 → 走势范围`，默认压「全部」，6 条 eval 橙线。

---

---

### §2026-09-22-goalnn-course-switch-cache-tier（2026-09-22，用户报障：多课程并行切课程要等几秒）

- **背景**：慢快照**整体**按课程键控，而其中最贵的几笔探测（节点 ping 1.5s、共享 hub 观测面 1.2s、
  push 机群探活、池历史聚合）与「在看哪门课」无关 ⇒ 切到没看过的课要原地重做一遍（实测冷 2883ms /
  暖 2ms）。**且「切课」自己发的 `setCourse` 会作废全部快照缓存**——作废缓存的动作与它保护的东西是同一个。
- **备选与否决**：① 后台为**所有**课程各暖一份快照 —— 否，等于 N 门课各探一遍（§366 慢探测预算，
  注释里已明令否决过）；② 切课时先给上一门课的快照、新课数据异步补 —— 否，「课程名 = B 而指标
  是 A」是 WYSIWYG 违规，比慢更坏；③ 缩短/去掉节点 ping 与 hub 探测 —— 否，那是「离线 vs 慢节点」
  的判据预算，砍了会把掉线说成健康。
- **决定**：快照**分两层键控** —— **机群级**（节点 / 本机槽位 / push 群 / hub 观测面）单条目全局共用
  （`core/swr-cache.ts`：新鲜直接给、陈旧先给旧值再后台重算、`clear()` 后必须等重算）；**课程级**
  （组件表 / 日志尾 / 阶段 / 账本尾派生）按课程键控；视图态动作（`setCourse` / `getGateHaltMode`）
  **不作废**任何快照缓存（判据 = `route.ts::VIEW_ONLY_ACTIONS`，`invalidatesSnapshot` 门禁钉住）。
  修复后：切课零新增机群级探测、4ms 上屏（`tests/server-api-course-switch.test.ts`）。
- **违反后果**：再把进程级探测放进按课程键控的缓存（或让视图态动作作废缓存），切课立刻退回「几秒」，
  且没有任何页面会报错——只有用户手感能发现。
- **追加（同日晚，用户指令：「让动作后的第一帧也不再冷算」）**——切课修好后只剩**动作路径**还在首帧冷算：
  **按「重算贵不贵」分处置，而不是按「缓存住在哪个文件」**。① 动作路径收成**一个入口**
  `api.invalidateAfterAction()`（server.ts 不再逐个缓存手写作废，漏一个就退化成「动作后卡几秒」）；
  ② **课程级快照硬清**（`slowSnapshots.clear()`：重算毫秒级，组件存活/日志尾/阶段这类动作结果必须
  即时上屏，不值得为它引入陈旧窗口）；③ **机群级探测 / hub 观测面 / 调度器视图软作废**（`refresh()`：
  读路径先给旧值、重算丢后台）——它们的重算要等 1.2–20s 的探测或 python 子进程，让请求等它 = 动作后
  首帧又卡几秒；④ 软作废的**前置条件**：重算体不许按住事件循环 —— 调度器视图的默认执行体从
  `spawnSync` 改成异步孪生 `runRunPythonAsyncScript`，否则「后台重算」是假的（连能返回的旧值响应也发不
  出去）；⑤ `invalidateSlowSnapshot()` / `invalidateLoopQueue()` 降为**硬清**（只给产物导入与测试夹具归零）。
  「动作结果即时上屏」不靠缓存：结构（组件存活、节点行的 enabled/url、worker 行、执行面 mode）与
  **暂停意图/生效回执**（`readPauseFacts` 现读控制文件）都在请求里现算。
- **违反后果**（追加项）：把软作废改回硬清、或让重算体退回同步 `spawnSync`，首帧立刻退回「几秒/子进程
  冷启」，而页面完全不报错；门禁侧靠**悬挂探测桩**把这种回归变成 1s 内明确红
  （`tests/server-api-course-switch.test.ts` / `tests/server-api-loop-queue.test.ts`：把 `refresh()` 改回
  `clear()` 可复现红），`tests/web-app-coursematrix.test.ts` 钉住「server.ts 不再逐个缓存手写作废」。
- **追加②（用户指令：「复查其余动作路径（导入产物、冒烟、节点编辑）」——复查结论 + 一处漏网修复）**：
  复查口径 = 「动作 POST 返回后，下一次 `/api/state` 要不要等一次机群级探测或子进程」（客户端动作后只重拉
  `/api/state`，见 app.tsx `doAction`）。逐条查「动作后到底谁被作废」：
  · **节点编辑**（`setNodeEnabled`/`setNodeConcurrency`/`registerPushWorker`/`removePushWorker`）：POST =
    配置回写（毫秒级、无 HTTP），首帧 **6ms** ✔；
  · **冒烟**（`smoke`/`smokeTrain`/`nodeSmoke`）：POST 本身是长动作（真 rollout / 里程碑等待，秒–分钟级，
    **记在动作请求上**而不是帧上），首帧 **6ms** ✔；
  · **导入产物**（`/api/deliverUpload`）**曾有漏网**：server.ts 自己写了两行**硬清**（`invalidateSlowSnapshot()
    + invalidateHubAdmin()`）⇒ 导入后第一帧冷算机群级探测（本机实测 **1575ms 冷 / 6ms 暖**）。已改为同一个
    `invalidateAfterAction()`——导入改的是**课程产物**（权重/账本/eval_log），「哪些节点在线」一个字都没变，
    硬清它纯浪费；课程级那一半仍是硬清，所以新 iter / 评估行下一帧就上屏。
  · **未改（观测，带实测）**：`/api/pool`（节点统计面板）冷 **2448–2503ms**（逐节点 ping 2.5s 超时 ∥ + 池历史
    聚合 + codeHash），但它**不在动作路径上**（课程键控 30s TTL，动作一律不作废）⇒ 不是「首帧冷算」，而是
    「最多 30s（TTL）/ 5min（面板轮询）陈旧」；客户端的 `poolFreshNonce`（切课 / iter 前进 / 连接恢复）会
    `?fresh=1` 强制重算 ⇒ 那些时刻要等 2.5s（独立面板，不堵 `/api/state`）。
  · 同族事实（已一并修，见追加④）：`importDeliverZip` 走 `spawnSync` —— 导入期间**事件循环被按住**，
    其它请求与刷新器都排队。
  · 门禁：`tests/web-app-coursematrix.test.ts` 钉住 server.ts 里**硬清函数一个都不许出现**
    （`invalidateSlowSnapshot`/`invalidateHubAdmin`/`invalidateLoopQueue`）+ 必须有 `invalidateAfterAction()`。
- **追加③（用户指令：「把 /api/pool 也改成 SWR，让节点编辑后池面板不再等 30s/5min」）**：池视图
  （`/api/pool`）把一个 zip 里最贵的东西装在一块儿：**结构**（节点行 enabled/status、local 槽数，
  来自 cfg）与**探测**（逐节点 ping 2.5s 超时 ∥ + 池历史聚合 + codeHash + selfNode `/v1/status`）。
  写成「Map<课程, {at, view}> + 命中即返回」的硬 TTL 缓存，两个后果互为代价：① 动作（如「停用节点」）
  不碰它 ⇒ 关掉的节点在池表里还能显示最多 **30s（TTL）/ 5min（面板轮询间隔）**，而同一页上方的注册表
  行已改成「已停用」——两处事实不合；② 硬清它又要等 **2.5s 冷算**（实测 2448–2552ms）把面板按在
  「池统计加载中…」。
  · **决定**：池视图换成 `core/swr-cache`（**每课程一份**，课程键控不变）；动作后
    `refreshPoolViews()` 软作废（写进 `invalidateAfterAction()` 这个唯一入口）；显式 `?fresh=1`
    （手动刷新 / 重试）仍是**硬清 + 等重算**——那时操作员要的就是「现在就给我新的」。
  · **客户端的另一半**（否则软作废没意义：池轮询间隔 300s，没人会去看它）：`doAction` 成功后推
    `poolFreshNonce`，`NodeStats` 的再校验改成「立即软拉一次（即时、2ms）+ 在服务端 `cachedAt`
    未推进前有界重拉（1.5s 间隔，最多 3 次）」；首读本来就是服务端现算的（`cachedAt ≈ 现在`，
    例如切到一门没看过的课）则直接收工。**实测**：动作后首帧 **2ms**（旧值、`cachedAt` 未动），
    **~2.5s** 后后台重算落地、面板自动变新（面板以 `cachedAt` 推进为「新的一份到了」的判据）；
    旧行为是「最多 30s/5min 不变」或「硬清按住 2.5s」。
  · 门禁：`tests/server-api-pool-swr.test.ts`（见追加⑤：已改成「第一帧就是新结构」）；共享桩提为
    `tests/helpers/probe-stub.ts`（`probeStub()` + `guardMs()`）。
- **追加⑤（用户指令：「把池视图的结构与探测拆成两层，让节点编辑真的第一帧就上屏」）**：追加③ 的 SWR
  只是“首帧不卡”，**首帧给的是旧结构**：一个 zip 里两件快慢差三个数量级的事装在一条缓存里——
  **结构**（节点行/顺序/`enabled`/local 槽数，cfg 事实、毫秒级，且就是操作员刚拨下的开关）与
  **探测**（逐节点 ping 2.5s 超时 ∥ + 池历史聚合 + codeHash + selfNode `/v1/status`，冷算实测
  2448–2552ms）。于是无论怎么处置都错：不碰 ⇒ 池表旧状态超 30s/5min（与同页注册表行矛盾）；
  硬清 ⇒ 按住面板 2.5s；整条软作废 ⇒ 首帧仍是旧状态（要等后台重算 ~2.5s）。
  · **根上的观察**：**这份视图里没有任何“按课程”的东西** —— cfg.nodes / rl.local_slots / tmp 下最新
    活跃流（`aggregateNodeHistory` 不收课程参数，只扫 `tmp/**` 取 mtime 最新的 meta）/ 本机 codeHash /
    selfNode 存活性全是**机器事实**；`course` 只是回显字段。
  · **决定**：拆**探测层** `PoolProbes`（单条目全局 SWR，与 `snapshot-cache.FleetProbes` 同规）
    ⊕ **结构层**（`assemblePoolView` 每请求现算：节点行/顺序/`enabled`→`status:disabled`、local 槽数）；
    **删掉按课程键控的 `Map<课程, cache>`**（切课不再重算 2.5s 探测）。`cachedAt` 仍是**探测层**时刻
    —— 客户端靠它推进判断「重算落地」（结构不需要任何再校验：它本来就实时）。
  · **实测**：冷算（首次打开节点页）2520ms；**切换课程再读 0ms**（旧：每门课各 2.5s）；动作后第一读
    **1ms** 且 `cachedAt` 未推进（结构已新、探测仍旧）；后台探测重算落地 2515ms。页面脚注同步改成
    「结构实时；探测列 Ns 前更新」。
  · **门禁**（`tests/server-api-pool-swr.test.ts` 改写）：第一帧就断言 `status:disabled` + local 槽数
    已变 + `cachedAt` 未推进 + 停用行历史列仍属旧探测；已验：把整条视图按探测缓存（旧式单层）会红
    （首帧拿到旧结构）。另：`tests/server-api-pool.test.ts` 钉住**跨课程共用同一份探测**。
- **追加⑥（用户指令：「看看 /api/evalboard 是否也该按快慢分层」）——复查结论：**不需要分层**（它没有探测类
  输入），但顺手补了一处**反向缺口**（动作后结果不即时）。
  · **为何不分层**：它全部输入都是**读盘 + 纯聚合**，没有一笔 http/子进程/ping —— `loadRows`（store 按月分片）/`loadBatches`/`ladderWithGod`/`readRunnerState`/`read-through 入账`。本机实测：冷算
    **0–1ms**；入账 2000 行 **4–8ms**（全重复去重路径 4000 行 5ms）；`loadBatches` 200 批 0ms；数据根
    (`dashboard/data/evalboard`) 在本机是空的。所以池视图那条「结构 vs 2.5s 探测」的轴**在这里不存在**，
    分层会是空重构。它如果哪天真变慢，那是**数据量轴**（eval_log 全量重解析 + store 全读 + 逐行去重）
    → 该做的是增量入账（按字节偏移）与按课程分片，而不是本主题的 SWR。
  · **反向缺口**（顺手修）：`invalidateEvalBoard()` 此前**只**由 30s 的爬梯 ticker 调；而写它输入的正是
    那些动作（入队/中止/爬梯启停）——客户端确实在动作后 `refresh()`，但非 fresh 的读会命中 30s TTL 内的旧
    视图 ⇒「已入队」的批次最长等 30s（TTL）/5min（页轮询）才上屏。已把 `invalidateEvalBoard()` 挂进同一入口
    `invalidateAfterAction()`，用**硬清**（0–1ms 冷算，没有“先给旧值”的价值；且它按课程键控，整张清掉就是
    每门课重读一次）。
  · **门禁**：`tests/evalboard-board.test.ts` 新增「动作后非 fresh 的再读就能看到新批次」（暖一份空视图 →
    入队 + 建批 → `invalidateAfterAction()` → 再读能看到）；已验：拿掉那句 invalidation 会红。
- **追加⑧（用户指令：「把评估板视图的 loadRows 也做成增量（按课程分片或按字节偏移），让缓存未命中只剩纯聚合」）**：
  追加⑦ 治掉了 eval_log，这一轮治账本行本身。
  · **根因**：`store.loadRows` 每次全读 + 全解析 `games/*.jsonl`，且在**同一条缓存未命中路径**上；
    `ladderTick` 更把它放进**课程循环里**（N 课 = 整本账读 N 遍）。实测 2 万行：单次 26ms，
    ladderTick 3 课 **73ms**（每 30s 一轮）。
  · **决定**：抽 `tail-read.ts`（「按字节偏移读新增尾巴」的**唯一**实现，`ingest.ts` 与 `rows.ts` 共用）：
    `readTail` = 单窗口原语（含偏移/半行/不可信判据，与追加⑦ 同规），**`readTailDrained`** = 循环到
    文件末尾的生产入口。`rows.ts::loadRowsCached` 按**分片**记住 `{pos, rows}`：分片未动 → 零 IO、
    零解析、**连返回的数组都是同一个实例**；只增长（append-only 账本的常态）→ 只读尾巴、旧行**对象
    实例**都不换；截断/同尺寸改写/inode 变 → 那一片整片重解析（安全侧）；分片被删/新增 → 相应增删。
    行序 = 分片名排序（`YYYY-MM.jsonl` ⇒ 月份序，比 `readdirSync` 的返回顺序**更**确定）。
    `view.ts` / `auto-ladder.ts` 改用它；`auto-ladder` 还把账本读取提到课程循环**外**（原本 N 课 N 遍）。
    `store.loadRows` **保留原样**：CLI / 对账要的是「刚从盘上重读一遍」的语义，缓存版只服务于会话内视图。
  · **实测踩到的坑（已修，且是必顶的）**：单窗口 4MB 对上一个 **4.5MB 的月分片**只读到前 **8006/20000**
    行；而增量读只在文件**变动**时才回来 —— 剩下的行**永远补不上**。所以生产入口必须是
    `readTailDrained`（循环到 EOF / 末尾半行）。该 bug 在写单窗口测试时是绿的（周分片小于窗口），
    只有拿 2 万行真语料实测才炸出来。
  · **实测**（2 万行）：未变动 **0.01ms**（旧 26ms）、追加 20 行 **0.38ms**；ladderTick 3 课 **73ms → 0.67ms**；
    整视图冷算 **78ms → 38ms**（删掉的那 40ms 就是重复重解析，剩下的就是纯聚合）。
  · **门禁**：`tests/evalboard-rows-incremental.test.ts` 9 例（**同实例身份** = 没重解析、只增长时旧行实例
    不换、截断/同尺寸改写整片重读、新分片月份序、分片删除、末尾半行、坏行跳过、空根/多根隔离）；
    **已验**：把 `loadRowsCached` 内部换成 `store.loadRows` → **3 例红**。另在 `tail-read` 侧加一例
    「文件大于单窗口 → `readTailDrained` 一次读完整条尾巴（且 `readTail` 单窗口确实会丢）」钉住那个坑。
- **追加⑩（用户指令：「把『输入指纹缓存』这套提炼成可复用原语，替掉控制台剩下那些拿时间当判据的
  小 TTL 缓存」）**：追加⑨ 的那套判据落成原语 `dashboard/src/core/fingerprint-cache.ts`。
  · **原语**（同步；与 `swr-cache` 分工见文件头）：`createFingerprintCache<T>({ signature, backstopMs,
    now? })` —— 命中 = 指纹相同 **且** 未超兵底；指纹变了**立即**重算；命中返回**同一实例**（调用方
    可拿它当「真的没重算」的证据）；`get / getWithStatus / peek / invalidate(key?) / clear / stats`。
    兵底的定位写死在文档里：**兜「指纹清单将来漏了某个输入」的陈旧上限，不是 TTL**（取 600s > 所有
    轮询间隔）。另配 `fileSignature` / `filesSignature`（清单式输入的公共写法，只 stat 不读内容）。
  · **选型判据一并写进原语头注**（这是本追加最想留下的东西）：**采样**（活体观测，无法指纹化：节点
    ping / hub HTTP / python 扫全部 tmp / 机群探活 → 继续用 `createSwrCache`，那里的窗口表达的是
    「多久探一次」）· **失败兜底**（busy 5min 自解锁、坏配置 1s 重试：时间就是要表达的东西）·
    **内容摘要**（`codeHash` / `engine_epoch`：输入就是全部内容，指纹不可能更便宜）· **重算本身很
    便宜**（毫秒级 → 加缓存只是加复杂度）。
  · **迁移/清理（都带实测）**：
    ① 评估板视图改用它（判据不变，退化面为零）；实测 2 万行 **命中 0.041ms**（指纹本身 0.039ms：
    行 0.010ms + 文件清单 stat）、冷算 62ms —— 原语没有引入开销；
    ② `pool.ts` 的**本机 codeHash 5s TTL memo 直接删掉**：实测这份摘要只要 **3–5ms**（145 文件 /
    2.1MB），而它住在自带 30s 节奏、本身要等 ~2.5s ping 的探测层里 —— 挂窗口换不到任何东西，只多一个
    陈旧面；内容摘要这类**正确处置是「不用缓存」**，不是「换指纹」；
    ③ `buildEvalCkptsView`（每请求扫 weights 目录）**不加缓存**：本机 `nn-training/weights` 不存在
    （0 腿，实测 0.5ms），而它的成本=对文件逐个 stat，指纹也得做同一批 stat ⇒ 无收益（真变慢时该做
    的是把「目录清单」与「逐文件 stat」分层）。
  · **踩到的两个坑（都有门禁）**：
    ① **原语会把 key 喂给 `signature`** —— 视图原来的 key 是装饰过的 `evalboard:<course>`，于是行指纹
    算到一把**不存在的课程**上（恒为 `-`）⇒ 签名恒等 ⇒ **永不重算**（静默出错，四个用例当场红）。
    已把 key 改成业务身份（课程名）并在原语文档里写死这条 + 加一条原语用例；
    ② **测试桩「一次性放闸」是个陷阱**：`probe-stub.release()` 只放行当时已注册的探测，而后台重算里
    探测的注册时刻取决于它前面的 `await`（`localCodeHash` 的 async import 恰好排在 ping 之前）⇒
    放闸之后才注册的探测被**永久悬挂**，池视图用例从绿变红。已改成「关闸 + 放行」（`hold = false`）。
  · **门禁**：新增 `tests/fingerprint-cache.test.ts` 10 例（命中同实例 / 指纹变立即重算 / 兵底到点重算 /
    **重算后重取指纹**（入账场景：不会每读都重算）/ 按 key 分条 / `getWithStatus` 命中标记 / `peek` 不
    记账 / invalidate 三态 / key 即身份 / `fileSignature`·`filesSignature`）；视图 16 例改到原语上仍全绿
    （旧判据换回 `at < 30s` ⇒ 10 例红的性质未变）。
- **追加⑨（用户指令：「看看评估板视图那 38ms 纯聚合能不能按课程缓存（只重算变化的课程）」）**：
  追加⑧ 把未命中降到只剩聚合，这一轮把聚合本身也按课程缓存（但**不用 TTL 当判据**）。
  · **根因**：视图缓存的判据是 `Date.now() - at < 30s` —— 与「数据变了没」毫无关系。于是
    ① 没变也更每 30s 重算一次（`/eval` 页与首页摘要都是 **300s** 轮询，等于每轮都白付一次聚合：
    实测 2 万行单课 22–85ms）；② 变了反而可能在 30s 内**拿旧视图**（新评估行/新批次最长等 30s）。
    两个方向都错，根子是同一条：**拿时间当数据的代理**。
  · **决定**：缓存键的判据换成**输入指纹**（`viewInputSignature`）——
    `账本行（按课程，增量滚动 FNV）/ batches / requests / requests.done / ladder 工作副本 /
    ladder 正本 / runner_state / space_calibration / eval_log 两个候选 / curricula` 的
    `size:mtimeMs` + 行指纹。命中 = 指纹相同 **且** 未超 `VIEW_BACKSTOP_MS`；指纹变了就**立即**
    重算（不等任何 TTL）。`VIEW_BACKSTOP_MS = 600s` 的定位是**兵底**（比 300s/15s 的轮询都长）：
    万一将来有人给视图加了个读取却没进清单，陈旧上限就是它 —— 不是「过期就丢」的 TTL。
  · **按课程**：行指纹按课程分隔（聚合视图 `course=''` 用全课程指纹）。实测 2 门课各 1 万行：
    **命中 0.044ms**（旧口径每次 >30s 的读都 22ms+）；只改 cB 后 **cA 0.67ms（命中）/ cB 13ms
    （重算）**；无变化的轮询 0.039ms。`fresh=1` 与 `invalidateEvalBoard()` 语义不变。
  · **踩到的坑（差点静默丢数据）**：`eval_log` 一开始**没进清单** —— 它是**入账的触发源**，
    不列它就会命中缓存、根本不跑入账 ⇒ 新评估永不上屏（新行只能等兵底或动作）。已把两个候选
    路径都列进清单（`courseEvalLogCandidates`，日志后来才出现时指纹也会变），并单钉一条用例。
  · **门禁**：`tests/evalboard-view-cache.test.ts` 16 例 —— 命中（内层数组同实例 + `ingested` 归 0）、
    **过 30s/5min 仍是命中**、本课程新行/别的课程新行（只重算变化的那门）、聚合视图全课程指纹、
    逐项输入变了都**立即**重算（行为断言：批次 / 请求→ladderState / runner_state / space_calibration /
    阶梯工作副本 god 基线）、`eval_log` 新行→入账后立即重算、`fresh`/`invalidate`/兵底、以及
    「清单含全部标签 + 改任一临时根文件指纹必变」（防清单漏项）。**已验**：把判据换回旧的
    `at < 30s` ⇒ **16 例中 10 例红**。
  · **语义变化（已写明）**：缓存命中时返回 `{...cached.view, ingested: 0}`（这次调用确实没读入
    新行），内层数组实例不变 —— 客户端本来就不消费 `ingested`（`eval-types.ts` 已补注释）。
- **追加⑦（用户指令：「给评估板入账做增量（按字节偏移），别每次缓存未命中都全量重解析 eval_log」）**：
  追加⑥ 判明评估板的风险轴是**数据量**，这就是那一轴。
  · **根因**：`ingestCourseEvalLog` 每次 `readFileSync` 整份 `eval_log.jsonl` 再逐行 `JSON.parse`；
    `ingestRows` 每次 `loadDedupKeys` 读**整个 store**（全部课程、全部月份）。两者都在
    `buildEvalBoardView` 的**缓存未命中**路径上（30s TTL 过期 / `?fresh=1` / 动作后重算），且随
    账本与日志**线性增长**。本机 2.2MB / 2 万行语料实测：全量解析 **9–12ms** + 去重扫描 **81–83ms**
    ≈ 每次未命中白付 **~93ms**。
  · **决定**：入账改**按字节偏移只读新增尾巴**（`readEvalLogTail`，偏移语义=**最后一个换行之后**）：
    ① 末尾半行**不消费**（训练进程可能在行中间 flush；现在切下来会被当坏 JSON 丢掉，而它下一拍就是
    完整一行）；② 偏移**不可信**才从头读 = 首次 / 体积变小（截断）/ inode 变了 / **体积没变却被动过**
    （同尺寸原地改写，无从知道改了哪一段——宁可整份重读，去重保证幂等）；③ 单次上限 4MB，窗口读满仍无
    换行（单行超长）整窗消费，否则永远读不动；④ 位置 memo 键 = `<数据根>|<日志路径>`（store 是
    append-only 账本、控制台无清库路径，故不为「库被清空」重置；换 `EVALBOARD_DATA` 即从零重读）。
    另一半是 `knownKeysFor`：**去重键集 memo**（指纹 = `games/*.jsonl` 的 `name|size|mtimeMs`，只 stat
    不读内容）——本进程 append 后刷新指纹（不自我失效），外部进程（回填 CLI / 另一个控制台）改过 store
    指纹自变即重载。`ingestRows` 因此加了可选 `known` 形参（默认仍现扫，行为零变化）。
    顺手把日志路径从硬编码 `REPO_ROOT/tmp` 改为 `tmpLogsDir()`（与课程发现**同源**；默认零变化）——
    否则 `BCITY_TMP_LOGS_DIR` 重定向只重定向一半。
  · **实测**（同样 2.2MB / 2 万行）：**无新增 0.06–0.08ms**、**新增 1 行 0.27–0.30ms**（旧：每次 ≈93ms）。
  · **门禁**：`tests/evalboard-incremental-ingest.test.ts` 13 例——`readEvalLogTail` 钉**偏移契约**
    （半行不消费→补齐才消费、截断 reset、同尺寸改写 reset、超长行不卡死且偏移每拍前进、无新增偏移不动、
    文件不存在不抛），集成钉（首读全量→再读只认新增、末尾半行、轮转重开、空课程）；memo 钉（store 未变
    复用**同一份** Set、本进程 append 后仍命中、外部改动重载并看到新键）。
    **诚实说明**：这是**性能修复**，行为**不可观测**（去重幂等 ⇒ 重读与否入库结果相同），所以门禁是
    「偏移契约」的单元测试 + 实测数字，而不是「旧实现会红」的行为用例；唯一行为差异是同尺寸原地改写
    （新实现选整份重读=安全侧），已单独一条钉住。
  · **未做（下一步的明确入口）**：缓存未命中路径上仍在 `loadRows`（store 全读；本机 2 万行 **69ms**，
    整视图冷算 **86ms**）——要再砍就得做 per-course 分片 / 按字节偏移的增量 `loadRows`，那是下一轮。
- **追加④（用户指令：「把产物导入的 python 调用改成异步，导入期间控制台不再整体卡住」）**：控制台服务端
  **只有一个事件循环**，而导入路径上三处同步操作把它按住（上限 300s 的 `spawnSync` python 导入器 +
  512MB 上传体的 `writeFileSync`）。按住期间 `/api/state`、5s 慢快照刷新器、局域网其它查看者的读取全部
  排队（“导入时整个控制台卡住”），而且它让追加②/③ 的「重算丢后台」名存实亡（旧值响应要等 `spawnSync`
  返回才发得出去）。
  · **决定**：控制台跑 python **只有两种模式**——`spawnRunPython`（detach，长任务）与
    `runRunPythonAsyncModule/Script`（异步捕获，要结果的短任务）；`importDeliverZip` 改用它并 `await`
    （POST 本来就该等这次结果），`saveDeliverUpload` 改 `fs/promises.writeFile`；**删除**同步变体
    `runRunPythonSyncModule/Script` 与私有的 `runSync`（留着就会被再次用上），`SyncRunResult` 更名为
    `RunPythonResult`（名字不能再提「同步」）。语义不变：仍是「跑完拿结果 + 超时杀进程报 `timeout`」。
  · **实测**（真 python）：`-m platform` 53ms 期间事件循环 tick 8 次（`spawnSync` 会是 0）；真实导入路径
    （`importDeliverZip` 跑 `remote.deliver_zip`，坏 zip 快速失败）42ms 期间 tick 7 次，失败原因照旧翻成
    人话上屏。
  · **门禁**：`tests/server-no-blocking-python.test.ts`——扫 `src/server/**` 的**调用**（`spawnSync(` /
    `execSync(`，注释里提名字不算），命中即红并列出文件；另有「两条路都在、同步孪生不得回来」一条。
    （范围只限 `src/server/**`：`src/{core,launch,evalboard}` 是启动器/CLI，进程自己就是终点、无并发读要在乎。）

---

<!-- OLD-NUMBER-MAP: 自动生成，勿手改 -->


---

> **第二轮归档（2026-10-11）**：`DECISIONS.md` 第三次瘦身把 **2026-09-24 起、正文 >12 非空行**的 **18** 条决策全文按主题落到本节（第一轮 2026-09-23 见上文）。家族分组只归类、只连线，结论与理由一律引原文；`DECISIONS.md` 索引行末尾的指针 = `docs/nn/console.md` §11「决策正文归档」· 锚 `### §<id>`。

**家族谱系（同一问题的先后进展按主题归并，先后为时间序）**

- **A｜节点统计与贡献度**（4 条，2026-09-26～10-06）：`§2026-09-26-nodes-decouple-from-course` → `§2026-10-02-goalnn-worker-contribution` → `§2026-10-02-nodes-lastcontrib-winner-must-have-completed-round` → `§2026-10-06-goalnn-offline-leg-sampling-exclusion`
  - 末条决定（原文节录）：**剔除离线腿整段**——例 `x21-psh-a` it9..87。……
- **B｜课程 pill 精确化**（1 条，2026-10-02）：`§2026-10-02-goalnn-course-pill-precision`
  - 末条决定（原文节录）：hub 观测面纯加法（inflight 行 `claimed_ago`/`computing_ago`；顶层 `peeked_courses`……
- **C｜告警坞与磁盘预警**（2 条，2026-10-03～10-09）：`§2026-10-03-goalnn-dashboard-alert-dock-global` → `§2026-10-09-goalnn-self-node-disk-alert`
  - 末条决定（原文节录）：agent 单源两层阈值——**预警 `DISK_WARN_MB=4096`（纯观测）** + **拒收地板……
- **D｜控制台请求路径与内存**（3 条，2026-10-03～10-07）：`§2026-10-03-goalnn-request-path-zero-aggregate` → `§2026-10-07-pool-history-large-stream-rescan` → `§2026-10-07-logtail-bounded-read`
  - 末条决定（原文节录）：两条都改「有界读」——`logTail` 尾部窗口（`LOG_TAIL_BYTES = 256KB`，文件 ≤ 窗口时与旧实现……
- **E｜指标表抵轮转拄录**（1 条，2026-09-28）：`§2026-09-28-goalnn-console-metrics-harvest`
  - 末条决定（原文节录）：① 控制台侧修：`snapshot-refresher` 新增抗轮转抄录（**独立 15s 节拍**），对**所有已开课**课……
- **F｜evalBoard 停用与评估时间口径**（2 条，2026-10-05～10-06）：`§2026-10-05-evalboard-off` → `§2026-10-06-goalnn-eval-cloud-time-utc`
  - 末条决定（原文节录）：**读侧**转换（历史数据必须修正）：`server/iters.ts` 的 `readEvalSummaries` /……
- **G｜回放导出与趋势图**（3 条，2026-10-06～10-09）：`§2026-10-06-goalnn-replay-export-eval-round-picker` → `§2026-10-09-goalnn-compare-trends-modal` → `§2026-10-09-goalnn-ppo-live-rows`
  - 末条决定（原文节录）：worker 每轮末经 `POST /admin/worker-prefetch` **只报 jid**（形状未变不发 / 失败静默退避 12 轮 /……
- **H｜哨兵路径必须实存**（1 条，2026-09-30）：`§2026-09-30-goalnn-dashboard-sentinel-paths-must-exist`
  - 末条决定（原文节录）：① 哨兵路径改指真实家（`common/protocol.py`）；② 加**机械守卫**……
- **I｜账本 pid 与存活判据**（1 条，2026-10-11）：`§2026-10-11-goalnn-ledger-pid-not-liveness`
  - 末条决定（原文节录）：**账本 pid 降级为提示，不再是判决**（S1 只针对 selfNode：`hubServer`/`trainingLoop` 的换代……

**家族 A — 节点统计与贡献度**

### §2026-09-26-nodes-decouple-from-course（2026-09-26，节点统计与课程解耦 + 按天窗口）
> 决策 `DECISIONS.md` §2026-09-26-nodes-decouple-from-course。归档 2026-10-11（第二轮瘦身）。

**来历**：控制台节点页自称“机群级”，但 `aggregateNodeHistory()` 一直只聚合 `tmp/**` 里 mtime
最新的**那一个** `dist-agent-meta.jsonl`（旧动机：避免旧训练流数千条历史淹没新数据）——实际是
「最近活跃那一门课」的页。plan/nodes-decouple-from-course.plan.md（2026-09-24 用户指令 + 2026-09-26
评审修订）。

**决定**：① 数据源合并**所有**训练流（课程目录 + 独立 eval run 目录），逐流取完成水位
（账本 `iteration`）**只用于过滤进行中那一轮**；② 视图按**本地日**分桶、`?days=` 切窗口
（today/yesterday/7/all/N）；③ 课程内序号 `it` 是**课程内**序号、跨课不可比，**不进任何展示
字段**；④ `aggregateNodeHistory()`（全量、与窗口无关、进 SWR 缓存）⊕ `projectWindow()`（纯投影）
⇒ 切天零重算，预筛钉在 epoch；⑤ 健康度取「最新完成轮」（跨课按**完成时刻**选，`nodeHealth` 判据
不变）；pill 的 `lastContrib` 与节点表**共用同一份 agg**；表格状态列改名「成功率」（窗口内完成率）
与 pill「产能」分列分名。

**被否决**：把「全局 it 基准」当跨课对齐口径（`it` 是课程内序号，课 A 的 it300 会把课 B 的 it50
全算成 0 贡献，看着像掉线）；预筛随窗口变（会让 `days=1` 与 `days=all` 读不同文件集 ⇒
「切天零重算」不成立）；把「最新完成轮」按 it 大小排序（停摆课的高序号会误胜）。

**违反后果**：展示面出现 `it` ⇒ 跨课比较无意义（同一数字两门课含义不同）；按 it 选最新完成轮 ⇒
停摆课永久占据基准，活跃节点被算成 0 贡献（假离线）；UTC 换算 ts（训练机本地时间）⇒ 傍晚的局
跨天错桶。

**落点**：`dashboard/src/server/pool-history.ts`（byDay / projectWindow / resolveWindow /
lastContrib）、`server/api/pool.ts` + `snapshot-cache.ts`（两个消费者）、`web/view/pool-types.ts` +
`NodeStats.tsx`（Segmented + 列改名）；正文 `docs/nn/console.md §16`。

**二轮评审补正（2026-09-26，同日）**：① `aggregateNodeHistory()` 加**进程内 memo**（池根 + epoch +
候选指纹〔路径/mtime/体积〕+ `AGG_MEMO_MIN_MS = 30s` 时间下限）—— 两个消费者共一份，训练中
（meta 逐秒追加）重扫节奏也封顶（否则快照刷新器每 5s 重扫全池）；② **水位只作用于计数/样本，
时间戳/错误列取全部行**：`isSlowNode` 与「最近成功/失败」是**可达性**口径（含进行中那一轮），
统计是数据卫生口径 —— 两者混用会把「轮前段就交完活」的节点推回上一轮时刻、在 30 分钟窗边界
把「慢」误判成「离线」（2026-09-11 报障的反面）；③ 「最近失败」与「最近错误」同按**近一小时**
判定；④ 预筛锚点随**池扫描根**取（默认路径逐字节不变）⇒ 单测可端到端验预筛；⑤ 预筛命中数
按**扫描深度护栏**算（`tmp/**` 下 131 个 meta 文件 ≠ 实际命中的 15 个流），ts 解析不出的行丢弃、
不再落进 1970-01-01 桶。

**被否决（二轮）**：只给候选流数加硬上限（静默丢流，面上看不出、行却少算）；memo 只留指纹不留
时间下限（训练中 meta 逐秒追加 ⇒ 指纹每秒都变，等于没缓存）；把 `lastFailTs` 从窗口改成窗口无关
的全量最大（脚注说的近一小时就变成假话）。

### §2026-10-02-goalnn-worker-contribution（2026-10-02，并行 worker 贡献度：承接面归属 + 两个单位组永不合并 + 课程只作 breakdowns 轴）
> 决策 `DECISIONS.md` §2026-10-02-goalnn-worker-contribution。归档 2026-10-11（第二轮瘦身）。

- **背景**：7 门课并行、2 个云端 worker 领活的场景下，「谁干得多」在数据面上不成立：采样侧只有绝对
  局数（无份额/无课程维度/无盯盘窗）；PPO 侧**归属在结算那一刻被丢掉**——`job_completed` 由训练侧写
  （`remote/hub_client.py::mark_job_completed`）且无 worker，身份只在 hub 承接结果那一刻可得。评审另纠
  两处：`hub/store_leases.py::mark_completed` 是生产零调用者的死代码（改它没有数据）；`DayBucket` 无
  per-event 时间戳（滚动窗不能从日桶投影，须有界子日事件环）。
- **备选与否决**：① 做一个综合贡献分（局 + job + 秒加权）——否：口径混算（与「成功率/产能分列分名」
  同款裁决相悖），且会把 7 门课之间的差异抹平；② 把课程维度接回「按课缓存」——否：2026-09-26 解耦
  裁决不动，课程只作 breakdowns 轴（按课名、不用 `it`）；③ 让云端 PPO worker 的采样局也计进 PPO 组
  （或反向合并）——否：两组分母/单位/失败语义都不同，用户裁决**角色隔离**（归属由来源决定），同名不合并；
  ④ 滚动窗从日桶投影——否：日桶只有日级计数、无子日时间戳，会做出看着对实际错的窗。
- **决定**：① hub 承接面新增归属事件（**扩事件不新建账本**）：`accept_result` 成功写
  `job_result_accepted`（worker = 显式传入 ∪ 当前租约持有人，push 腿 `push:` 前缀），三条 409 路径
  （`_post_result` 早退 / `store_result` 失败 / push 输家）写 `job_rejected`；结果 POST 补 `X-Worker-Id`
  （`post_result`，与 claim 同一身份）。事件与训练侧 `job_completed` 同册（`tmp/<课>/training_log.jsonl`），
  读侧按 `job_id` join。⚠ 身份缺失（旧 worker 无头）⇒ 回退当前租约持有人，但 `lease_worker` 住在每课
  `_JobStore`（`_HubQueue` 没有）⇒ 必须经 `_store_of` 解析，结果面不得 500。② 面板两组**永不合并**
  （采样=局 / PPO=job），份额分母组内自洽，缺数据「—」；课程维度只作 breakdowns（机器×课矩阵 + 单点依赖
  标记）；新增 `近 30 分钟/近 2 小时`滚动窗（既有 4 档一字不动），滚动窗吃**有界子日事件环**（2h+10min 保、
  每节点 20000 条、触顶 `rollingTruncated` 出脚注）。③ 落位：节点页主体（份额列表 ⇄ 矩阵）+ 首页一行
  缩略（同一份聚合的 `compactSummary` 裁剪，防两份真相）。
- **违反后果**：把两组分母互加/做综合分 ⇒ 产出既非局数也非 job 数的假数；按名字归并同名身份 ⇒ 把采样机
  与云机 worker 当同一台机器；用 `mark_completed` 或训练侧 `job_completed` 补归属 ⇒ 永远空手（写手无
  身份）；从日桶投影滚动窗 ⇒ 窗内数字静默失真；缩略行另起一份计算 ⇒ 首页与节点页对不上；`_append_attribution`
  直接调 `hub.lease_worker` ⇒ 旧 worker 的结果面 500（全量门禁抓到，回归用例已钉）。
- **指针**：全文 → `docs/nn/console.md` §23 · `docs/nn/remote-transport.md` §55；计划 →
  `plan/worker-contribution-view.plan.md`（2026-10-02 评审修订版）；回归 → `dashboard/tests/worker-contribution.test.ts`
  （12 例）· `nn-training/tests/hub/test_worker_attribution.py`（6 例）；实现 → `dashboard/src/server/contribution.ts` ·
  `dashboard/src/web/view/contribution.ts` · `dashboard/src/server/pool-history.ts`（滚动环/byCourse）·
  `nn-training/remote/push_dispatch.py`（`_append_attribution`）· `nn-training/remote/job_lifecycle.py` ·
  `nn-training/hub/result.py`。

### §2026-10-02-nodes-lastcontrib-winner-must-have-completed-round（2026-10-02，节点「贡献 0 / 离线」误报的根治）
> 决策 `DECISIONS.md` §2026-10-02-nodes-lastcontrib-winner-must-have-completed-round。归档 2026-10-11（第二轮瘦身）。

- **症状**：控制台节点 pill 把 `self` 显示成「贡献 0 / 离线」，而它是当天贡献最高的节点
  （窗口内 rollout 9644 + eval 1950 局）；表格展开行的「最近完成轮贡献」也是 0。
- **根因**：`lastContrib` 取自跨流的「最新完成轮」winner，而 winner 的完成时刻写作
  `completed?.atMs ?? src.mtimeMs`（`dashboard/src/server/pool-history.ts`）——**一轮都没跑完**
  的流（没有 `iteration` 事件）也会带着 meta 文件的 mtime 进场，而它常常是最新写入的那个 ⇒
  抢走 winner ⇒ `contribAtBase` 落在它那条**没跑完**的轮上 ⇒ 没参与那轮的节点全被算成 0 局。
  数字对得上：线上 `mac=130 / a95=38` 正是崩溃循环流 `h4-hurt-f75` 那条 it1 的逐节点计数。
  0 局 → `nodeHealth(0, 并发)` = `offline` → pill 报「离线」。
- **决定**：winner **只在真跑完过至少一轮的流**（`completedIt !== null`）里选；全部流都没跑完
  ⇒ `latestRound = null` + `lastContrib` 空表（消费方得 -1 = 「无池数据」），**不挑一个充数**。
  实现形状：`FlowState` 增 `completedIt`（该流账本最后一个 `iteration` 的 it），判据只用它。
- **被否决**：改 `nodeHealth`（不再用「最近完成轮贡献」判离线）—— `console-types.ts` 记着
  2026-09-20 **用户指令**「健康度只由最近完成轮的贡献数判定，与 ping 探测无关」⇒ 那是刻意的
  语义，不是洞。故「该轮确实交了 0 局 ⇒ 仍判离线」这条**不动**（它现在是诚实的 0，而不是被
  别的流污染的 0）；若将来要改成窗口口径，属新指令。
- **落点**：`dashboard/src/server/pool-history.ts`（`FlowState.completedIt` + winner 资格）
  · 类型文档 `web/view/{console-types,pool-types}.ts` · 回归
  `dashboard/tests/server-pool-history.test.ts`（+2 例：崩溃流不得抢 winner /全员未完成 ⇒ 无完成轮）。

**指针**：事故现场 `tmp/h4-hurt-f75/`（含其崩溃循环的真因）· 训练侧修复
`DECISIONS.md §2026-10-02-goalnn-engine-pool-midround-pin` · 课程 pill 的状态精确化
`plan/course-pill-precision.plan.md`（不同面：那个是**课程** pill）。

### §2026-10-06-goalnn-offline-leg-sampling-exclusion（2026-10-06，用户指令：offline worker 完成的轮算节点 PPO 贡献、不算 rollout/eval 贡献）
> 决策 `DECISIONS.md` §2026-10-06-goalnn-offline-leg-sampling-exclusion。归档 2026-10-11（第二轮瘦身）。

- **背景**：云机离线腿（`nn-training/remote/offline_eval.py` + `hub/store_offline.py`）替本机跑掉一段
  it 的 rollout/eval；控制台「采样贡献」照本机 meta 账本算，把这批轮记在本机节点头上。
- **口径（用户选定）**：**剔除离线腿整段**——例 `x21-psh-a` it9..87。
- **决定**：腿 = 课程账本里 `offline_artifact` 事件带的 it 集合（`pool-history.readOfflineLegs`）；
  剔除发生在**计数入口** `ingestLine`（日桶/课维度只有「天」粒度，事后扣减无 it 可依），行在
  ①逐流 it 分布 / ②日桶 / ③滚动环 / ④计数之前就返回；腿集合进聚合 memo 的**指纹**
  （变更后清流态重读，延迟 ≤ `AGG_MEMO_MIN_MS` 一个窗口，不做「一变即作废」）。
- **为什么不能只剔「云机写的行」**：云腿的 meta 行**根本不写进本仓** `dist-agent-meta.jsonl`
  （2026-10-06 实测 `tmp/x21-psh-a`：`"node": "cloud"` = 0 行），只剔云行 = 什么都不剔。
- **代价（已知并接受）**：腿区间里的**本机行**一并被剔。实测 26 课里 11 课有腿、全场 297,181 行
  剔 20,688 行（7%）；`x20-adv2-max` 剔 9,336 行（腿从 it0 起）、`x21-psh-a0` 腿 5..150 = 整课、
  `x20-adv3-kind-r2` 腿在尾段（保留行只到 it31）。要「只剔云行」得先把云行写进 meta（写侧改动）。
- **不动的部分**：PPO 贡献走 `contribution.ts` 的 `job_result_accepted` / `job_completed` 事件，
  不经本模块 ⇒ 照旧统计（正是用户要的那一半）。
- **违反后果**：把剔除挪到投影层（事后扣）：日桶无 it 可依，只能漏剔或错剔。


**家族 B — 课程 pill 精确化**

### §2026-10-02-goalnn-course-pill-precision（2026-10-02，pill 精确化：hub 派发面接进 pill + 只读读面拿 iters 判收官）
> 决策 `DECISIONS.md` §2026-10-02-goalnn-course-pill-precision。归档 2026-10-11（第二轮瘦身）。

- **背景**：两起独立缺陷。① pill 的在线课五态全是**本地进度词**；h4-aim-c0 的首个 job 被一个误启
  持有者「有心跳地」按住 27 分钟（真 GRAD 33.7s，对照 k10/k25 同配置 2.7/3.3 分钟），三道既有
  防线结构上判不出（孤儿要零心跳 / 熔断要租约过期 / 队列停滞检测看 pending→completed 缺口），
  而 pill 只会说「等回传」。② h4-aim-k10/k25 跑满 40 轮仍显示「推进中」——只读读面按盘重建计划
  却拿不到 `iters` 预算，`state='done'` 从未点亮。
- **备选与否决**：① 对「有心跳但慢」加自动处置（回收/降优先级）——否：先要读数面跑一段再定阈值
  与动作（plan O1），且不动调度是本刀的边界；② 用账本 `run_complete` 当收官判据——否：它是上一次
  run 的陈述（改大 iters 续跑后陈旧），收官 SSOT 是预算，第二份判据必然分叉；③ pill 布尔
  `peeked`——否：无法区分「旧 hub 没字段」与「确实不在窗口」；④ 控制台自己判收官——否：显示层
  不新增判据；⑤ 本机 inflight 与「排队·无人取」并置——否：对不上 hub jid = 本机在算，必须压过排队态。
- **决定**：hub 观测面纯加法（inflight 行 `claimed_ago`/`computing_ago`；顶层 `peeked_courses`
  = 60s 内被 `peek_jobs` 返回过候选的课程集；只被 `/admin/queue` 读，调度判据零引用）· 收官判据
  单点 `worker/loop_tasks.budget_exhausted(it, iters)`（`iters<=0` ⇒ False；`LoopRunner.planner`
  行为逐字节不变），读面 `plan_course(iters=)` 跑满 ⇒ 空任务表 ⇒ `QUEUE_DONE`，
  `waiting_state(finished=)` ⇒ `WAIT_IDLE` + 诚实文案（不新增 WAIT kind）；预算 = 课程声明
  `curricula/<课>.jsonc`（读不到 ⇒ 0 = 不限，保持今天行为）· pill 四态（卡住/等回传/排队·无人取/
  预取中）+ 龄 + jid 连接（本机/远端）+ 未登记持有者点名；`PILL_STUCK_SEC=300` 是**展示层常量**，
  不得被 hub/训练侧 import。
- **违反后果**：展示字段接进 `_claim_locked`/优先级 ⇒ 展示需求烧进调度语义；读面写第二份收官判据
  ⇒ pill 与实际续跑各说各话；缺龄编 0 ⇒ 卡死 27 分钟显示成「刚认领」。
- **指针**：全文 → `docs/nn/remote-transport.md` §54 · `docs/nn/training-stack.md` §28 ·
  `docs/nn/console.md` §22；计划 → `course-pill-precision.plan.md`（评审 P1–P4 已并入）；回归 →
  `tests/hub/test_queue_observe_pill.py` · `tests/worker/test_loop_tasks.py` ·
  `tests/trainer/test_loop_plan_waiting.py` · `dashboard/tests/training-pills.test.ts`。


**家族 C — 告警坞与磁盘预警**

### §2026-10-03-goalnn-dashboard-alert-dock-global（2026-10-03，告警坞全局化：收官横幅按课成列 + 七类条目全可关可复制）
> 决策 `DECISIONS.md` §2026-10-03-goalnn-dashboard-alert-dock-global。归档 2026-10-11（第二轮瘦身）。

- **背景**：用户 2026-10-02 两条指令（收官横幅要全局可见 / 所有横幅可关闭可复制）。改前收官横幅读面是
  单课单值（`StateView.loopComplete` + 按课程键控的 `computeSlowSnapshot`）⇒ 不切课看不到「已经跑完了」；
  七类条目里 4 类没有 ack、7 类全没有复制。
- **备选与否决**：① 停机 ack 换到新键空间（新 kind + 新表）——否：无收益的净回归（升级后重弹红条），
  且要双表并读 + 迁移；② 保留 `loopComplete` 单值做兼容——否：第二份真相（server/web 同批构建无版本错位）；
  ③ 聚合塞进按课程键控的慢快照——否：全课聚合会被按「请求课程」各缓存一份，切课即重算、并发各算一遍；
  ④ 聚合遍历全部已知课程（含历史课）——否：几十门历史课账本在盘上，逐拍全扫是浪费（同 harvest 闸）；
  ⑤ 给收官条造「立即恢复」——否：第二份真相（N6）。
- **决定**：收官横幅读面扩为 `loopCompletes: Record<course, LoopComplete>`，聚合落 `state-view.ts`，判活用
  共享 `trainingLoop` 的全局存活事实，课程清单 = 已开课 ∪ 查看课，条目按课成列、标题带课名、按课名排序；
  新 `alertAckKey(kind, subject, eventId)` 统一事件身份键（`cloudHaltAckKey` 委托它 ⇒ 停机键逐字节不变），
  存储仍用同一张表（常量改名 `TC_ALERT_ACKS`、值冻结 `tc.cloudHalt.ack`）；`AlertItem.copyText` 由
  `withCopy()` 统一派生（三行纯文本），`AlertDock` 用现成 `CopyButton`（icon）与动作区分区。
- **违反后果**：改 `visibleCloudHalts` 的「只弹本课」= 重演 2026-09-14 事故；换停机键 kind = 用户重关一次红条；
  开第二张 ack 表 = 双读双写 + 迁移；给 `alerts.ts` 引进 IO/localStorage = SSR/水合红线（它必须仍是纯函数）。
- **指针**：全文 `docs/nn/console.md` §24 · plan `plan/dashboard-banner-global.plan.md`（评审修订版，§11 处置表）。

### §2026-10-09-goalnn-self-node-disk-alert（2026-10-09，self 节点低盘从「静默」变「响亮」：预警档 4096 + 告警坞条目 + 徽标；**拒收地板 2048 冻结**）
> 决策 `DECISIONS.md` §2026-10-09-goalnn-self-node-disk-alert。归档 2026-10-11（第二轮瘦身）。

- **背景**：2026-10-08 self 节点 1h41m（08:13–09:55）不参与 rollout/eval——D: 可用空间破 2048MB
  硬地板 ⇒ 每个作业回 503 ⇒ trainer 连 9 次瞬时失败停派；全程 `node self: offline` 0 次、控制台零告警、
  `diskFreeMB` 从没上屏（`/v1/status` 早就带回它，只是没人渲染）。故障在操作员视野里不存在。
- **备选与否决**：① 把**拒收**地板抬到 4–5GB——**否（轨迹否决）**：实测训练中盘长期停在 1.2–1.8GB，
  抬线 = 节点在几乎全部训练时段拒收一切作业（比故障更糟）；② 纯档位级 ack 键——否（`TC_ALERT_ACKS`
  只增不减 ⇒ 同一浏览器 warn 档一辈子只响一次，正是本案要消灭的静默）；③ 纯事件级键——否（持续态
  每次重算都真 ⇒ 疲劳）；④ D 先行（dashboard 本地兜底阈值）——否（A 落地前 ping 上一个磁盘数都没有，
  `selfDisk` 恒 null，告警永不出现）；⑤ agent 自动清 tmp/——否（删训练产物不可逆，是操作员的决定）。
- **决定**：agent 单源两层阈值——**预警 `DISK_WARN_MB=4096`（纯观测）** + **拒收地板
  `DISK_FLOOR_MB=2048`（冻结；准入判据抽 `decideTaskAdmission()` 纯函数）**，回差 512；五字段
  （`diskFreeMB/diskLevel/diskWarnMB/diskFloorMB/diskLevelSince`）走既有 `/v1/ping`（零新增探测，
  顺带覆盖全机群）与 `/v1/status`；dashboard 搬运到 `selfDisk`，告警坞新一类条目
  （`warn`→warn / `critical`→err；ack 事件身份 = **档位 × 进档时刻**），NodeStats 徽标上屏
  （旧 agent 无档位 ⇒ 只显 MB）。
- **违反后果**：抬地板 ⇒ 节点永久拒收；拿档位当拒收判据 ⇒ 回差带 [2048,2560) 里告警说「已在拒收」
  而 agent 正在收活（后果句只能由 `freeMB < floorMB` 判）；纯档位 ack ⇒ 早期预警只响一次；
  看板硬编码 MB ⇒ 阈值以后改了 UI 漂开。
- **测试/证据**：`tests/agent/disk-level.test.ts`（14 例：边界/回差/不抖/准入守门 3000MB⇒accept/
  上报接线源码守卫）· `dashboard/tests/web-alert-dock.test.ts`（新一类：回差带不说拒收、换档与复发
  必重弹、同严重度排在停机前）· `dashboard/tests/web-app-nodestats.test.ts`（徽标口径 + SSR）·
  `dashboard/tests/server-api-node-views.test.ts`（新 agent 解析 / 旧 agent null）。
  —— 全文（评审 F1–F11 处置 / 逐文件落点 / 驳回的抬线论证）→ `plan/self-node-disk-alert.plan.md` ·
  评审 → `plan/self-node-disk-alert.review-bf.md`


**家族 D — 控制台请求路径与内存**

### §2026-10-03-goalnn-request-path-zero-aggregate（2026-10-03，控制台重载 ~10s + 常驻 1GB：请求路径零聚合 + 聚合增量入账）
> 决策 `DECISIONS.md` §2026-10-03-goalnn-request-path-zero-aggregate。归档 2026-10-11（第二轮瘦身）。

- **背景**：用户 2026-10-03 报「dashboard 重载 ~10s + 进程占 1GB」。实测：`/api/state` 40 连击
  17/40 落 0.3–2.7s、WS 涨到 1.38GB、空载 CPU ~30% 单核；`aggregateNodeHistory()` 冷算 1057ms /
  +116MB、命中 memo 仍 37ms（walk 在 memo 前）、`listCourseLedgers()` 9.9ms/次无 memo。
- **备选与否决**：① 只降 `LARGE_META_BYTES`（少读几份大文件）——否：**丢历史窗口**（把内存换成错数，
  与「全部根治」口径冲突；本 plan 用增量而非截断换性能）；② 新增一个 `createSwrCache<ContributionView>`——
  否：WC-plan §1.3 明禁的**第二个缓存层**，且会与 `fleetProbeCache` 各算一份 `agg`；③ 后台刷新器为缩略
  的 inflight 多 await 一次 hub 探测（1.2s）——否：为不显示的数字付超时预算、拖慢整拍；④ 给 G7 开
  「纯在飞 worker 可缺失」的例外——否：那是把不一致写成规格；⑤ 跨流同毫秒平局沿用 mtime 序——否：
  增量下不可复现（旧流 mtime 会被新写入推走），canonical 目录名升序才是「增量/全量相等」的必要条件；
  ⑥ truncated 流也做增量累计——否：与「只读尾部」两条口径打架，28.1/15.6MB 两条流数字必变。
- **决定**：三条一起做（缺一条只是把症状搬位置）——
  **R1** 贡献度缩略挂 `FleetProbes.contributionBrief`（`computeFleetProbes` 后台顺手产出；
  `inflight` 走 `peekHubAdmin()` 的上一拍值），`state-view.ts` 只读缓存（请求路径零聚合）；
  **R2** `aggregateNodeHistory` 改「扫描 memo（同 `AGG_MEMO_MIN_MS`）+ 每流增量入账（`size:mtime`
  指纹；未变零读、变大读 `[offset,size)` 分块游标、回退/重写/水位后退全量重建）+ 可合并桶归并
  （每流尾窗口截尾 + `(ts, seq)` 归并再截尾；`>=` 决胜同规）+ 水位 `pending` 翻转」；
  **R3** `listCourseLedgers` 消费 `scanPoolStreams()`（一次 walk 两组候选），PPO memo 判定前置。
- **违反后果**：把聚合放回请求路径 = 每请求 47ms 同步扫描 + 每 30s 1s 级全停（本事故重演）；用
  `split` 全文读 = 13 万行数组 + 116MB 峰值（JSC 堆高水位不归还）；反向扣减水位 = 双计/漏计；
  两个消费者各扫一遍 = R1 的病根同构；truncated 流做增量 = 贡献度数字与面板不一致。
- **落点**：`dashboard/src/server/{pool-history,contribution}.ts` ·
  `dashboard/src/server/api/{snapshot-cache,state-view,overview}.ts` · `dashboard/src/server/server.ts`（注释）·
  `dashboard/tools/perf-probe.ts`（新）· 回归 `dashboard/tests/{server-pool-history,server-api-state-view,worker-contribution}.test.ts`。
- **指针**：全文 `docs/nn/console.md` §25 · plan `plan/dashboard-reload-perf.plan.md`（评审修订版 A1–A6）。

### §2026-10-07-pool-history-large-stream-rescan（2026-10-07，池历史大流：文件大只决定「怎么读」，不决定「要不要重读」）
> 决策 `DECISIONS.md` §2026-10-07-pool-history-large-stream-rescan。归档 2026-10-11（第二轮瘦身）。

- **背景**：用户报「没开训练时控制台空置，WS 在 280–856MB 锯齿」。原 plan 把根因定为「45 个大流每 5s/15s
  各重读一遍尾部 ≈ 每拍 5 万次 `JSON.parse`」。**评审（同日）先用 memo 判据 + 既有绿用例证伪了它**：
  `aggMemoReusable` = 「指纹相同 ⇒ 复用、与时间无关」⇒ 空置无写入 ⇒ 指纹（全 meta 的 `dir|mtime|size` +
  腿指纹）不变 ⇒ 命中 ⇒ 连流循环都不进。盘面也与原 plan 不符：池根是仓库根 `tmp/`，199 个 meta / 126.8MB，
  其中 13 个 >2MiB、5 个 >8MiB（不是 45 个）。
- **决定**：改重建判据 —— 拆出 `grewOrChanged`，大流条件改成 `src.size > LARGE_META_BYTES && grewOrChanged`
  （阈值分支保留 ⇒ truncated 读法与口径一字不动）。真代价 = 「只要本循环被进入（任一流变动 / 首见 / 腿指纹
  变化），所有 >2MiB 的流**无论自己变没变**都重读尾部」⇒ 一个流追加连坐 12 个大流。顺带：`readChunkLines`
  逐行重建尾串（O(n²)，1MiB≈2GB 临时字符串）改 `start` 游标 + 块末归位一次（O(n)）；新增只读端点
  `/api/poolCounters` 供空置取证（纯读，不触发聚合）。
- **否决与备选**：①「空置降频 / 新增 `hasLiveTraining`」—— 要新造第二份「有没有课在训」的判据，与
  `loop-queue.ts:204`「别再往外要第二个 `training: string[]`」冲突，且其前提已被证伪；②「调高
  `LARGE_META_BYTES`」—— **方向反了**：阈值越大，走全量分块读的流越多，而 truncated 分支是**尾部 512KB
  有界读**、更便宜；③「大流一律改走增量」—— 会让「只读尾部」与「累计全史」两条口径打架（原注释已写明）。
- **后果**：856MB 峰值真凶**仍未定位**（pool-history 已被排除）；候选清单与下一步取证（空置取两次
  `/api/poolCounters`，`computes` 不涨即确认）见 `docs/nn/console.md §33`。
- **落点**：`dashboard/src/server/pool-history.ts`（判据 + 游标）· `dashboard/src/server/api/pool.ts` +
  `dashboard/src/server/server.ts`（端点）· `dashboard/tests/server-pool-history.test.ts` ·
  `dashboard/tests/server-api-pool.test.ts` · 全文 → `docs/nn/console.md` §33。

### §2026-10-07-logtail-bounded-read（2026-10-07，`logTail` 改尾部窗口读：空置 WS 280↔856MB 的真凶）
> 决策 `DECISIONS.md` §2026-10-07-logtail-bounded-read。归档 2026-10-11（第二轮瘦身）。

- **背景**：上一条把池历史排除（`aggMemo` 命中 ⇒ 空置零重算）后，峰值仍未定位。这次**先测量**：
  临时探头（`dashboard/tmp/probe-idle-cost.ts`，只读）逐路径测「耗时 + **未 GC 的 heapΔ** + rssΔ」
  ⇒ `componentViews` 2348ms / heapΔ **94.9MB** / rssΔ 260.9MB · `getSlowSnapshot` 751ms / **113.4MB** /
  303.9MB · `buildStateView` 2087ms / **138.7MB** / 216.7MB · `computeFleetProbes` 1333ms / 18.0MB。
- **根因**：`componentViews`（`views.ts:111`）对**每个**组件调 `logTail`，而 `logTail` 是
  `readFileSync(整个文件)` + 逐行 `new TextDecoder`，最后只取尾 5 行；本机 selfNode（sampler-agent.log）
  **22.5MB** + hubServer（hub-server.log）**56.2MB** ⇒ 单次读 ~80MB 磁盘 / 分配 ~95MB 堆 + ~100MB external。
  `startSnapshotRefresher` 每 **5s** 拍一次（`/api/state` 每请求再拍）⇒ 这就是锯齿。次要同款：
  `readLogTail.totalLines` 对 `fileSize ≤ 8MiB` 的文件 `readFileSync` **整个文件**只为数行数。
- **决定**：两条都改「有界读」——`logTail` 尾部窗口（`LOG_TAIL_BYTES = 256KB`，文件 ≤ 窗口时与旧实现
  逐字相同）；`totalLines` 分块计数（`countLines`，内存恒定 1MiB，与旧全文件版逐字节等价）。
- **否决与备选**：① 只修 `totalLines` 不动 `logTail`（真凶是 `logTail`，实测已定位）；② 给 `logTail`
  加结果 memo（浪费仍在首拍与失效后，有界读是根上的）；③ 轮转/截断组件日志（那是数据，不是缓存）。
- **后果**：heapΔ 降**两个数量级**（`componentViews` 94.9→**0.1**MB · `getSlowSnapshot` 113.4→**0.0**MB ·
  `buildStateView` 138.7→**2.8**MB · `logTail(22.5MB)` 3ms/0.0MB）；残留的 1.2–1.5s 是 ping/hub 的网络
  超时预算（1.5–2.5s），非内存。真机空置 WS 峰值复核待控制台重启后按 plan §6 采样（预期收窄到基线量级）。
- **落点**：`dashboard/src/server/api/logs.ts` · 测试 `dashboard/tests/server-api-logs.test.ts`（5 条）·
  全文 → `docs/nn/console.md` §34。


**家族 E — 指标表抵轮转拄录**

### §2026-09-28-goalnn-console-metrics-harvest（2026-09-28，逐轮实际值抗轮转抄录：表列不再依赖「谁在屏幕上」）
> 决策 `DECISIONS.md` §2026-09-28-goalnn-console-metrics-harvest。归档 2026-10-11（第二轮瘦身）。

**来历**：用户报障「两课并行，`h5a-earlydmg` 的击杀/残血/承伤全都有，`h5b-clean` 丢了一大半」。
查下来那五列（击杀/残血/承伤·杀/道具/耗时）**不是账本字段**，是 `/api/state` 扫 `it<N>` 现算后写
`<traj>/.pool-actuals-cache.json` 的派生值；而请求路径只算**查看课程**（`state-view.ts`），训练侧每轮
按 `keep_iters`（rl-config 缺省 3）删 `it<N>`（`rl/loop_guards_sweep.py::_rotate_cleanup`）⇒
「谁在屏幕上谁才有数」（实测两课缺口在时间轴上互补：h5a 缺 it22–25 ↔ h5b 抄录窗，h5b 缺 it7–17 ↔ h5a 抄录窗）。

**决定**：
① 控制台侧修：`snapshot-refresher` 新增抗轮转抄录（**独立 15s 节拍**），对**所有已开课**课
   （`training-enabled.txt`，与训练侧同一道闸）跑一次 `iters.readIterMetrics` 让缓存落盘；
② 两道闸：只抄在训课；账本 stat 签名（`size:mtime`）未变则跳过——**仅当上一轮把该课所有轮次都抄到**
   时才允许跳过（云机/回传腿的 `it<N>/per-game.json` 与账本行落地先后不保证，早一拍抄到 null
   必须重试，否则缺口被签名闸自锁 = 空白）；
③ 训练侧不动（不改 `keep_iters`、不加跨轮画像文件）：那是另一条腿的改动，留白另议。

**被否决**：调大这两课的 `keep_iters`（只拖长曝光窗口，`it<N>` 目录线性涨盘，且治不了下一门课）；
训练侧轮末把逐局画像写进跨轮文件（治本但要动账本口径 + python 侧 + 归档清单，超出本次报障范围）；
控制台侧不加签名闸（长驻服务 × 在训课数 × 天数：实测 27ms/课/拍的稳态整本账本解析纯浪费）；
抄录挂进慢快照那次 `run()`（会被节点 ping 1.2–2.5s 超时预算拖住，抄录赶不上轮转）。

**违反后果**：抄录节拍挪进慢快照刷新或改成「只抄查看课程」⇒ 本 bug 原样回来（列随轮转永久空白）；
去掉签名闸 ⇒ 在训课每 15s 解析一次整本账本 + 全量 eval 账本。

**落点**：`dashboard/src/server/api/snapshot-refresher.ts`（`harvestTrainingCourseActuals` /
`startSnapshotRefresher`）· `dashboard/tests/server-metrics-harvest.test.ts`（4 例）·
全文 `docs/nn/console.md` §20。
。


**家族 F — evalBoard 停用与评估时间口径**

### §2026-10-05-evalboard-off（2026-10-05，evalBoard 缺省停用：四处接线一门开关 + 账本冻结）
> 决策 `DECISIONS.md` §2026-10-05-evalboard-off。归档 2026-10-11（第二轮瘦身）。

- **背景（内存盘点 R4）**：首页 EvalBoard 摘要 + `/eval` 页 + 每 30s auto-ladder 是控制台请求
  路径上最后一块常驻聚合面；用户 2026-10-04 指令「先关掉 evalBoard」——**不删代码、不删数据**。
- **决定**：功能开关 `BCITY_EVALBOARD`（`src/core/feature-flags.ts::evalboardEnabled`，**缺省 `0`**，
  `=1` 开）一处控四处接线（首页面板 / `/api/evalboard` / 30s ladder ticker / `/eval` 页）；
  决策与计数器集中 `server/eval-board/routes.ts`，`server.ts` 零 `buildEvalBoardView(` 直调；
  `/eval` 停用时出说明页且**不注入任何 bundle**（`eval-app.tsx` 自己会轮询 API）；开关信号随
  `/api/state` 的 `evalboardEnabled` stamp 下发（同 `isBc` 机制），**`src/web/**` 零 `process.env`**。
  账本数据（`dashboard/data/evalboard/**`，`EVALBOARD_DATA` 可改根）**原样保留**。
- **冻结语义（2026-10-05 二轮评审R2-2 连带决定）**：`composeEvalBoardView` 是
  `ingestCourseEvalLog` 的唯一生产调用者（视图路径）⇒ **停用 = 入账停**；停机期间的新 games 行
  不进增量索引。**本阶段接受冻结**（R4 目标是内存）；持续入账（先 ingest 后归档）归阶段二
  账本归档 CLI（plan W7′–W9′）。训练侧 in-loop eval / `evalA` / §28 补评**不受影响**，只是新读数
  在停用期间不入控制台账本。
- **被否决**：① 删代码 + 删数据（用户明令不删；且阶段二归档还要用）；② 给 `loadRowsCached` 加
  LRU 上限（只改内存曲线，不停三处常驻；复杂度和风险都更高）；③ 只删数据留代码（数据是各轮
  评估的唯一读数，删了不可再生）；④ 只关首页面板（`/eval` 页 + ticker 仍常驻，内存收益不全）；
  ⑤ 开关读 env 进客户端 bundle（本轮 `Bun.build` 实证：`define` 只带 `process.env.NODE_ENV`
  ⇒ 产物里留裸 `process.env` ⇒ 浏览器 ReferenceError）；⑥ 门控点放进 `buildEvalBoardView` 内部
  （视图层还持有缓存/账本句柄，门要住在**调用面**才真停；且源码守卫无处可钉）。
- **未来会重犯**：「未使用的功能留在请求路径上」——本轮配机械守卫：
  `tests/evalboard-disabled.test.ts` 三类断言（缺省零 compose / ticker 源码门控 / `src/web` 零 env）+
  `evalboardComposeCalls()` / `evalboardRouteCounters` 逐调用计数。
- **违反后果**：客户端读 env ⇒ 首页白屏（ReferenceError）；门控落进视图内部 ⇒ `/api/evalboard`
  仍冷算 + 台账仍被 ingest（假停用）；说明页复活 `/eval.js` ⇒ `eval-app` 周期拉 API（等于没关）。
- **指针**：全文 `docs/nn/console.md` §29 · plan `plan/dashboard-memory-evalboard-off.plan.md`。

### §2026-10-06-goalnn-eval-cloud-time-utc（2026-10-06，用户报障：offline 回传的 eval 时间是 UTC）
> 决策 `DECISIONS.md` §2026-10-06-goalnn-eval-cloud-time-utc。归档 2026-10-11（第二轮瘦身）。

- **背景**：`worker/eval_track.py` 写 summary `time` 用裸 `strftime("%Y-%m-%d %H:%M:%S")`
  （写者本机钟）；云机 = UTC ⇒ 控制台把 `x21-psh-a` it10 显示成 `2026-10-05 21:39:04`，而同轮
  本地 iteration 是 `2026-10-06 05:39:00`（差 +8h），it80 之前的时间列还会**逆序**。
- **判据**：账本里没有时区字段，唯一可靠痕迹是 summary 的 `nodes` 含 `"cloud"` 键
  （`remote/offline_eval.py::CLOUD_NODE`）；逐局行自带 `node`，逐行判。
- **决定**：**读侧**转换（历史数据必须修正）：`server/iters.ts` 的 `readEvalSummaries` /
  `readEvalGames` 把含 cloud 的 `time` 按 UTC 解析后按本机时区写回**同格式**（本条落账时该函数名
  `readLatestEvalGames`，同日「按评估轮选」那条已泛化成 `readEvalGames(trajDir, iter?)`）；无 `nodes`
  的老行、非该格式的串一律原样透传（不猜）。写侧（新行带 `+00:00`）留作后续，不在本次。
- **备选与否决**：显示层/前端转 —— 否，指标表 / Hero / eval 弹窗三处消费，且历史行必须修正。
- **测试纪律**：bun test 在本机跑时 `getTimezoneOffset()` = 0（实测），UTC→本地是恒等 ⇒ 断言会
  **静默空过**；`tests/eval-cloud-time-utc.test.ts` 必须把 TZ 钉成 `Asia/Shanghai` + offset 卫兵。
- **违反后果**：把云机串按本地解析 ⇒ 时间列错 8h、按时间排序错乱。


**家族 G — 回放导出与趋势图**

### §2026-10-06-goalnn-replay-export-eval-round-picker（2026-10-06，用户令「导出 replay 支持任意 eval 轮」）
> 决策 `DECISIONS.md` §2026-10-06-goalnn-replay-export-eval-round-picker。归档 2026-10-11（第二轮瘦身）。

- **背景**：「导出 replay」只能导最新权重的轮。后端早就收 `iter` + `wver`（`POST evalReplays` →
  `worker/eval_replays_once.py`），卡点只在前端：弹窗以「此刻滤出视图」为数据源，导完的产物也按
  「最近一次 manifest」归因（`manifest.iter === 所选轮` 挡不住「同一轮的上一次成功导出」）。
- **备选与否决**：① 前端从滤出视图推轮 —— 否，「哪一轮评过」不在选择器视野里，失败轮也会进可勾选集；
  ② 保留 `evalReplayJob` 的「最近一次 manifest」语义、只在弹窗多加一层 iter 比对 —— 否，SIGKILL/OOM/
  子进程没起来时 python 写不到失败 manifest，同轮的旧产物就会被当成本次结果（假「导出完成」+ 重复交付）；
  ③ 只让 python 侧清旧 manifest —— 否，脚本可能根本没起来，清账必须在**控制台受理那一刻**；
  ④ 每轮一个 manifest 文件（`replay-export-<iter>.json`）—— 否，`replayExportPaths` 是既有的单路径契约，
  多文件会把「哪个是本次」变成扫描问题；⑤ 新增 api-client 的 POST helper —— 否，既有
  `postAction('evalReplays', …)` 已是唯一动作入口，加第二个 = 第二份真相。
- **决定**：① 选择器数据源 = 轮级账本（`iters.ts::readEvalRoundOptions`，summary-only 单趟，
  谓词与 `readEvalGames` 同源，`reusedWver` 单独标注）；② **归因不变量：`POST evalReplays` 受理即
  `rmSync` 旧 manifest**（抛则整次 POST 500，不吞、不「删不掉也照常起 python」）⇒「盘上有 manifest」
  此后只可能是本次写的；③ 归因判据只看 `manifest.iter === 所选轮`，失败 manifest 透传 `failReason`
  且其文件**不可下载**；④ 失败留痕是 python 的 `write_fail_manifest`（三处提前 return + 兜底 `except`
  rc=4，与成功 manifest 同 schema——控制台是白名单式重建，缺键 = 等于没写）。
- **违反后果**：拿掉受理时的清理 ⇒ 同轮的旧产物冒充本次结果，用户拿到「已完成」却点出 404；
  把失败 manifest 的 schema 改窄 ⇒ 控制台侧静默看不到原因（缺键不报错，只显示「无产物」）。
- **指针**：全文（现状 / 语义规格 / 落点 / 用例 / 二轮评审 F1–F10 处置）→ `plan/replay-export-eval-round-picker.plan.md`；
  控制台侧全文 → `docs/nn/console.md` §32；二轮评审 → `plan/replay-export-eval-round-picker.review-bf.md`。

### §2026-10-09-goalnn-compare-trends-modal（2026-10-09，首页趋势图加「比较课程」：跨课程端点独立于 /api/state）
> 决策 `DECISIONS.md` §2026-10-09-goalnn-compare-trends-modal。归档 2026-10-11（第二轮瘦身）。

- **背景**：用户要的是「首页趋势图右上角一个比较入口 → 一张大图叠 N 门课的同一指标；指标/口径/起止可切、
  课程可增删（含历史课）、打开期间自动刷新」。而 `/api/state` 的 `metrics` 只算**当前查看课程**一门课；
  `TrendChart` 又是「两序列 + 下标 x 轴」组件（多课 iter 网格不同 ⇒ 按下标画会把 it50 和 it10 叠在同一列）。
- **备选与否决**：① N 门课的序列塞进 `/api/state`——否（3s 全局轮询要为「可能没人在看的弹窗」每次读 N 份
  账本；冷开 8 门课是秒级同步读，还压在控制台事件循环上）；② 弹窗自带第二个刷新节奏开关——否（顶栏旋钮已管
  全局，两个节奏必然漂开）；③ 多课图沿用 eval 橙——否（8 门课全橙 = 认不出课；口径改由线型表达）；
  ④ 起止 it 复用 Hero 的「最近 N」——否（多课下每门的 N 不一样，「最近 10 轮」失去可比性）；
  ⑤ 顺手迁掉旧端点写死 `REPO_ROOT/tmp`（不随 `BCITY_TMP_LOGS_DIR` 重定向）的坑——否（另开任务，本端点不重复它）。
- **决定**：新增 `GET /api/compareTrends`（`?courses=a,b&metric=&source=&from=&to=`；≤8 门、逐个
  `sanitizeViewCourse` 剔除非法/不存在、剔空 ⇒ 400 而不静默回退）；课程级缓存 TTL 10s + 账本
  `mtimeMs:size` 指纹（命中不读日志正文）；弹窗**只在打开时**轮询、节奏复用 Hero 透传的 `refreshSec`
  （= app.tsx 顶栏旋钮），并带请求序号 + 「请求身份 ∩ 账本指纹」门闩；多课口径 = 课色实线（rollout）/
  课色虚线（eval）；封存课不可画（只读 manifest、无逐轮账本）；读账本最多最新 500 轮（`readIterMetrics`
  既有截断，图注写明）。
- **违反后果**：把跨课数据塞回 `/api/state` ⇒ 首页每次轮询都读 N 份日志（冷开秒级 + 事件循环阻塞）；
  丢掉指纹门闩 ⇒ 每拍 `setState` 把 hover 准星清掉、图周期性闪；起止/口径变化不立即重拉 ⇒ 用户看到的是上
  一个口径的读数（**假读数比空图贵**）；给弹窗单开一个节奏开关 ⇒ 两处节奏漂开，用户再也说不清「多久刷一次」。
- **测试/证据**：`dashboard/tests/web-compare-trends.test.ts`（档位表 / y 规则 / 切片 / 解析 / 选课 / 门闩 +
  大图 SSR 形状：数值 x 轴、缺值断笔、eval 虚线、空态、Hero 两分支入口）·
  `dashboard/tests/server-api-compare-trends.test.ts`（参数校验 / iter 切片 / eval 缺值 = null（**不是 0**）/
  无账本进 unavailable / 缓存命中·指纹·TTL 计数可证）· 门禁：dashboard `typecheck` + 全量 1479 用例（0 fail，
  含 `web-style-discipline` / `architecture-layering`）+ 三份 bundle + 仓根 `bun run check` 全绿。
  —— 设计全文（含评审 10 处事实修正 + 8 处规格补全）→ `plan/dashboard-compare-trends.plan.md`

### §2026-10-09-goalnn-ppo-live-rows（2026-10-09，首页 PPO 区加「每台一行」：谁在算哪一轮 / 下一轮下好了没）
> 决策 `DECISIONS.md` §2026-10-09-goalnn-ppo-live-rows。归档 2026-10-11（第二轮瘦身）。

- **背景**：首页 PPO 区只有一行历史份额；「此刻在干什么」的三个事实里，hub 有租约但不给 `course`/`it`，
  预取状态只住 worker 本地盘、**没有任何上行通道**；自主盘领整段任务包、不进 PPO 归属账本。
- **备选与否决**：① dashboard 直探 worker —— 否，直探键是 rl-config 的 `nodes[].id`（`self`/`mac`），
  与屏上的 env 派生名（`kaggle-c`）对不上；② 塞进 `/jobs/peek` 回包 —— 否，peek 的「不认领/无副作用/不动游标」
  有测试钉着（`tests/hub/test_priority_schedule.py`），写旁路表会把它弄脏；③ 把 live 行并进
  `contributionBrief` —— 否，那份 brief 要与 `/api/pool` 投影**逐字相等**（跨端点一致性守卫），而 live 是
  时间敏感读数；④ 每轮无条件上报 —— 否，常态空转的零信息 HTTP，且失败腿会拖慢预取节拍（实测 ≈1.6s/轮）。
- **决定**：worker 每轮末经 `POST /admin/worker-prefetch` **只报 jid**（形状未变不发 / 失败静默退避 12 轮 /
  绝不重试）；hub 解析 `course`/`it` 并在 `/admin/queue` 的 `worker_prefetch` 出读面（TTL 60s；**纯观测**，
  不进任何派发判据）；inflight 行补 `course`/`it`，**段归属按 `computing_ago` 分档**（已认领 ≠ 计算中）；
  live 行独立于 `contributionBrief`（`ConsoleStateView.ppoWorkerLive`）；自主盘轮次取「已补传产物」派生口径。
- **违反后果**：上报写进调度判据 ⇒ 观测腿能改派发（One-Author 破例）；live 塞进 brief ⇒ 跨端点一致性用例
  变 flake 源；不复用 `computing_ago` ⇒ 同一段等待在屏上被叫成两件事（「已认领」显示成「计算中」）。
- **测试/证据**：`nn-training/tests/hub/test_worker_prefetch.py`（11 例）· `tests/remote/test_soft_hold_prefetch.py`（+5）
  · `dashboard/tests/ppo-worker-live.test.ts`（13 例）· 分域守卫 `tests/hub/test_hub_queue_split.py` /
  `test_hub_admin_split.py` 同批更新（域成员 118→120、状态表 +2、admin 方法 9→10）。
  —— 全文（规格 / 评审 F1–F8 处置 / 逐文件落点）→ `plan/dashboard-ppo-live-rows.plan.md`


**家族 H — 哨兵路径必须实存**

### §2026-09-30-goalnn-dashboard-sentinel-paths-must-exist（2026-09-30，`specs.ts` 哨兵路径必须实存 —— 孤儿哨兵修复 + 机械守卫）
> 决策 `DECISIONS.md` §2026-09-30-goalnn-dashboard-sentinel-paths-must-exist。归档 2026-10-11（第二轮瘦身）。

**背景**：`dashboard/src/stack/specs.ts` 的 `localWorker` / `trainingLoop` 各有 `sentinel`（`core/reload.ts`
的 `snap()` 记 mtime，变了就重启进程；`core/sentinels.ts` 比对）。它是 `codehash-files.txt` 之外的**手工补面**，
注释写明「漏报 = worker 用旧协议跑新 job」。

**问题**：刀 2（S3，5624856，2026-09-23）把 `remote/protocol.py` 下沉进 `common/`，两条哨兵仍指旧路径。
`snap()` 对**不存在的文件**返回 `null` ⇒ 哨兵**永不触发**、一行日志都没有 —— 恰好就是它要防的那件事。
更糟：`dashboard/tests/local-worker.test.ts` 用 `endsWith('remote/protocol.py')` 把旧路径**断言住了**
（把 bug 钉成契约），于是 1229 个 dashboard 测试全绿，没有任何信号。

**决策**：① 哨兵路径改指真实家（`common/protocol.py`）；② 加**机械守卫**
`dashboard/tests/stack-sentinel-paths.test.ts` —— 扫 `specs.ts` 源码里所有 `'nn-training/…'` / `'tools/…'`
**文件**字面量，逐条断言 ①扫描面 ≥5 条（防「扫描面缩水 = 哑绿」）②`existsSync` ③是文件不是目录（目录 mtime 只在
增删条目时变，当哨兵同样哑）。**否决的备选**（只改路径、不加守卫）：搬家是本仓常态，而这种失效**完全哑**
（无报错、无日志，面板照常显示），下一次搬家必重犯。先证明守卫在**旧**代码上红，再改代码。

**理由**：可机械判定的不变量就该机械判定；「按路径监视」的东西被搬家静默孤儿化是这一类残渣的**共同根因**
（同源先例：`hub` 侧 S4 用 `hubImplementationFiles()` 目录枚举修过同一个坑）。

**影响面**：`specs.ts`（2 处哨兵路径）、`local-worker.test.ts`（断言改到新路径）、`WirePanel.tsx` /
`server/api/tunnel-ab.ts` 文案，新增 1 个测试文件。**不动**：`snap()` 语义与重启策略。

—— 全文（守卫口径 / 事故链）→ `docs/nn/engineering.md` §53 末节。


**家族 I — 账本 pid 与存活判据**

### §2026-10-11-goalnn-ledger-pid-not-liveness（2026-10-11，账本 pid ≠ 存活判据；plan/self-node-ledger-pid-desync + 首轮评审 F1–F14）
> 决策 `DECISIONS.md` §2026-10-11-goalnn-ledger-pid-not-liveness。归档 2026-10-11（第二轮瘦身）。

- **背景**：2026-10-10 现场 —— self agent 11:47:31 由 `/v1/restart` 换代（pid 8340 → 21300），
  控制台账本没跟上，于是①组件卡红点 `exited`、②`/api/pool.selfStatus = null`（节点统计页「agent 未启动」+
  磁盘徽标消失），而**同一页**的 `nodes.self.online=true` / ping 2ms / 达标 10/10 / `selfDisk.level=ok` 全是好的
  —— 一个读数坏掉，操作员看到的是「采集节点挂了」这个伪结论，且控制台上**没有任何按钮能修**。
  三条根因同时成立：①换代触发者在**控制台之外**（`trainer/dispatch.py:179` 的 M8 主动升级 →
  `POST /v1/restart`）⇒ 本地记账永远看不到新 pid；② `stepSelfNode` 的「已在运行」分支早退时**不写账本**；
  ③端口占用者这条自愈来源在 Windows 上可能给不出归属（`netstat -ano` 的 LISTENING 行 PID 0，**逐 socket**）
  ⇒ `ownerPidOf` 为 null ⇒ 那个「视为进程换代」的分支**永不修账本**。
- **备选与否决**：① **换 netstat 方案 / 引第三方进程表库**——否：加运行时依赖要论证（AGENTS §5），
  且正解是「**不依赖单一来源**」，不是换来源。② **让 agent 反向写控制台账本**——否：单向观测是既有设计。
  ③ **给远端节点做同样兜底**——否：远端节点**没有账本条目**，该症状在那一边不存在。
  ④ **顺手改 `stopAllManaged` 的端口兜底**——否：同族但**另一个后果**（清场漏杀），一个 PR 只一个语义。
  ⑤ **「账本 pid 只影响探测超时」（`pidAlive ? 4000 : 1200`）**——否（评审 F1）：那**还是**让被证实
  会陈旧的 pid 决定行为，且恰好把「账本陈旧」这一档（本案的修复目标）的预算压小 3.3×；它是后台 SWR 探测，
  4s 换不到任何东西。⑥ **把 `cloudflared` 也算进「有探针」**——否（评审 F3）：它的健康是 **hub 派生**的
  （hub 通 ∧ 无 url ⇒ true），会把「隧道进程已死」渲染成 `running`。
- **决定**：**账本 pid 降级为提示，不再是判决**（S1 只针对 selfNode：`hubServer`/`trainingLoop` 的换代
  都经过控制台 ⇒ 无实测动机，登记为预备案）。(a) `fetchSelfStatus` 拆掉 pid 前置闸，超时**恒 4000**；
  (b) `computeComponentHealth` 只对**有探测端点**的组件（判据 = `HEALTHY_PORTS` 有条目）在 pid 死时照探，
  `componentViews` 的 `alive = pidAlive || health===true`；(c) `ProcSpec.probePid`（selfNode = `/v1/ping` 的
  `pid`）+ `exit-watchdog::resolveLivePid`（① 端口占用者 → ② **组件自报 pid** → null）；
  (d) `stepSelfNode` 早退时也要用自报 pid 对齐账本（仍过 `pidHolderOf`，跨课错配不放松）；
  (e) 自愈路径（`healRecoveredErrors`）同样不得把陈旧 pid 写回去。两条来源都拿不到 ⇒ 只告警**且写明「需人工介入」**
  （去重键 `watchId#stalePid` 本身 = 「每换代周期一次」，不用改）。
- **违反后果**：再拿账本 pid 当存活判据 ⇒ 换代后假红（本案），且「采集节点挂了」会连带
  让人去查一个没坏的东西；把「两条来源都拿不到」读成「没事，只是换代」（③ 档原本文案）⇒ 假红挂一小时没人管；
  新增「pid 死也照探」而不给用例重定向账本 ⇒ 用例结论随「本机此刻有没有 agent 在跑」变
  （实测：账本换成死 pid 后 `web-ssr-console` 立刻红，`logHrefs` 只剩 `trainingLoop`）。
- **落地与门槛**：plan/self-node-ledger-pid-desync.plan.md（§10 = F1–F14 处置）·
  首轮评审 plan/self-node-ledger-pid-desync.review-bf.md；回归 = `dashboard/tests/self-node-ledger-pid-desync.test.ts`（20 例）
  + `exit-watchdog.test.ts` 的 T3/F6/F9 用例 + `web-ssr-console.test.ts` 自带 fixture 账本；
  **必红复核五刀全红**（改回旧逻辑 ⇒ 对应用例 fail=4/5/6/8/11）；
  `cd dashboard && bun run typecheck && bun run test`（1568 例）· `bun run check`（2482 例）· `bun run build` 均绿；
  **真栈现场验收未做**（未起控制台 / agent ⇒ 「8s 内自动跟上」与「kill 后仍 exited」只有单测证据，未在真机取数）。


---

> **第三轮归档（2026-10-11）**：`DECISIONS.md` 第四次瘦身把**仍带成篇正文、且正文 >6 非空行**的 **3** 条决策全文按主题落到本节（上一轮：三次瘦身切 >12 的 192 条 = 本节「第二轮归档」）。家族谱系**续上一张表**：沿用旧字母 = 同一族（链上含第一~三轮成员，全文在本节内），新族从本档下一个字母续编；只归类连线，结论引原文。`DECISIONS.md` 索引行末尾指针 = `docs/nn/console.md` §11「决策正文归档」· 锚 `### §<id>`。

**家族谱系（续上一张表，先后为时间序）**

- **家族 A｜节点统计与贡献度**（5 条，2026-09-19～10-06）：`§2026-09-19-console-wallsec-undefined-guard` → `§2026-09-26-nodes-decouple-from-course` → `§2026-10-02-goalnn-worker-contribution` → `§2026-10-02-nodes-lastcontrib-winner-must-have-completed-round` → `§2026-10-06-goalnn-offline-leg-sampling-exclusion`
  - 末条决定（原文节录）：**剔除离线腿整段**——例 `x21-psh-a` it9..87。……
- **家族 J｜受管组件面收口（workerServe 伪节点退役）**（1 条，2026-09-19）：`§2026-09-19-goalnn-retire-local-fake-node`
  - 末条决定（原文节录）：伪节点**整体退出控制台**——不是换个轴（原计划 R3-6 否决④的「收敛为节点轴」也不再需要），而是从「受管」这件事里退出。它此后只以**冒烟预演的一次性配角**存在（`stack/push.ts` 起、跑完/失败即杀）。……
- **家族 K｜evalA 串行队列与按键反应**（1 条，2026-10-06）：`§2026-10-06-goalnn-evala-serial-queue`
  - 末条决定（原文节录）：排队住唯一启动点 `server/eval-a-run.ts`：忙时返回「已排队（前面 N 个）」、子进程退出自动……

**家族 A — 节点统计与贡献度（续）**

### §2026-09-19-console-wallsec-undefined-guard（2026-09-19，bugfix：节点统计「机侧墙钟」显示 undefineds）
> 决策 `DECISIONS.md` §2026-09-19-console-wallsec-undefined-guard。归档 2026-10-11（第三轮归档）。

- **背景**：新列渲染 `${r.avgWallSec}s`；服务端进程未重启或旧 API 缺键时
  `undefined !== null` 为真 → 显示 `undefineds`。
- **备选与否决**：只提醒用户重启 dashboard —— 否，UI 不应把缺字段画成 undefined；
  只改服务端 —— 否，客户端仍可能吃到缓存/旧包。
- **决定**：展示层 `secCell`（仅正有限数 → `Ns`，否则 `-`）；`fetchPool` 将
  `avgWallSec ?? null` 归一；服务端继续显式写字段。
- **违反后果**：任何 `x !== null ? x : '-'` 模板在字段缺席时都会画出 `undefined…`。
- **落地**：`dashboard/src/web/app/panels/NodeStats.tsx`、`api-client.ts`；
  回归 `dashboard/tests/server-pool-history.test.ts`（secCell 语义）。


**家族 J — 受管组件面收口（workerServe 伪节点退役）（续）**

### §2026-09-19-goalnn-retire-local-fake-node（2026-09-19，用户指令：workerServe 伪节点直接从 dashboard 去掉）
> 决策 `DECISIONS.md` §2026-09-19-goalnn-retire-local-fake-node。归档 2026-10-11（第三轮归档）。

- **背景**：`workerServe`（`remote_worker_serve`，本机伪 GPU 节点）是控制台里的第五个受管组件：有卡片、有账本键、有日志页入口、有端口兜底清场、有变更检测重启、有一套「无可用 gpu_push 就回落本机」的 push 预设。用户口径：**「它只是用于 trainingloop 冒烟测试，用户只关心冒烟是否通过，不会手动去开启/停止伪节点」**。
- **决定**：伪节点**整体退出控制台**——不是换个轴（原计划 R3-6 否决④的「收敛为节点轴」也不再需要），而是从「受管」这件事里退出。它此后只以**冒烟预演的一次性配角**存在（`stack/push.ts` 起、跑完/失败即杀）。
  - **受管面全删**：`Component` 键、`COURSE_COMPONENTS`、`PLURAL`/`Registry.workerServes`、`ALL_COMPONENTS`、`restartSpecFor` 分支、`startComponent` 分支、`stopComponent` 端口表、`smokeComponent` 分支、`COMPONENT_LOGS`/`HEALTHY_PORTS`/`LOG_NAME_MATCH`、`WORKER_SERVE_ENTRY`/`workerServeSpec`（ProcSpec）。
  - **冒烟自起自停**：`stack/push.ts::startLocalWorkerServer` 直接 `spawnBg`（不再造 ProcSpec——它没有账本键可用），仍按课程取槽位 push 端口与 per-course work 目录（**双课同冒**不得互踩），20s 未就绪则杀掉自己起的进程再抛错（不再留一个没人认领的孤儿）。
  - **「一键本机 push」一并删除**：`applyLocalPushNodeConfig` / `localPushUrl` / `configurePushEndpoint` 的 `allowLocal` opt-in / `findHealthyGpuPushNode` 的 `includeLocal` / `PushTarget.viaLocalWorker` / `preset.ts` 的第三条启动顺序分支。**理由**：执行面解析在 2026-09-15 就已经把「缺 gpu_push → 自动回落本机」改成响亮报错（那会把「云机连不上」伪装成「训练正常」），剩下的 opt-in 只是测试口；而在伪节点不再是受管组件之后，这条路径唯一的效果就是**把课程 push 目标指向一条没人服务的本机地址**——留着就是一条静默失败通道。
  - **读面只留「识别」**：`NodeConf.local_push` 标记保留，`pushTargetFromConfig` 仍把它报成 `kind: 'local'`——历史配置里残留的 `local_push` 条目与指它的 `courses.<课>.push_node_url` 必须**看得见**（卡片会显示「执行面 = 本机」），否则操作员看到的是「一切正常」。复用扫描**一律排除**它（没有 opt-in 了）。
  - **UI 的连带退出**：`NODE_FACE_COMPONENTS` 例外名单删除（它存在的唯一理由就是这个键）；`ComponentFamilyId` 回到两族；`LogNavCard` 的 filter 消失（受管组件全集 = 日志页入口全集）；`TrainLaunchModal` 的 endpoint 文案改为「留空 = 复用 config 里 ping 通的 gpu_push；都没有则**响亮报错**」。
- **备选与否决**：① 保留卡片但默认隐藏——否（隐藏 ≠ 不存在：端口兜底清场仍会杀它、变更检测仍会重启它，操作员无法理解一个自己看不见的东西被谁停掉）；② 改成「节点轴」账本键（原 R3-6 否决④的延后项）——否（它的语义轴是**冒烟预演的临时件**：生命周期 20s、只服务一次预演、与任何 GPU 身份无关；给它造节点轴只是给一个不该常驻的东西一个常驻身份）；③ 顺手把 `run_rl.py --smoke` 的伪节点依赖也去掉（改用假执行器）——否（预演要证明的正是「真课程发布 job → 推送 → 执行 → 回传 → 落位」这条链路本身，换假件会让它不再证明它该证明的事）；④ 保留 `allowLocal` 供离线诊断——否（见上：它此刻唯一的效果是静默指向死端点）。
- **违反后果**：任何「重新给伪节点加受管键」的改动都会让它重新出现在「服务面 · 单例」卡行（用户明确不要的管理面）；任何在 `configurePushEndpoint` 里恢复「回落本机」的改动都会让云机连不上时的现象变成「训练正常」（旧缺陷原样复活）；把 `local_push` 标记从读面删掉则会让历史配置里的本机执行面**静默**留在 `courses.<课>.push_node_url` 里。
- **落地**：`core/{registry,types}.ts` · `stack/{specs,push,push-config}.ts` · `server/actions/{start,stop,restart,smoke,preset}.ts` · `server/api/{component-meta,logs}.ts` · `web/view/{component-groups,console-types,course-overview}.ts` · `web/app/panels/{LogNavCard,TrainLaunchModal}.tsx`。回归：`tests/push-config.test.ts`（本地回落 describe 重写为「没有写入口、只有识别面」+ 三把防回流尺子：受管组件全集 / 启动面与 spec 面 / 冒烟侧确实自起自停）· `tests/{server-api-logs,server-api-state-view,single-hub-tunnel,training-multi-course,web-component-groups,web-components,training-port-reclaim}.test.ts` 同步真值。训练侧只改一句日志提示（`remote/worker_server.py` 的 `CodeChangedError` 指引不再是「重起 workerServe」，而是「重跑 `remote_worker_serve`」）。


**家族 K — evalA 串行队列与按键反应（续）**

### §2026-10-06-goalnn-evala-serial-queue（2026-10-06，用户报障：「evalA 在某 it 执行过后，其它 it 再点按键无反应，需要刷新页面」）
> 决策 `DECISIONS.md` §2026-10-06-goalnn-evala-serial-queue。归档 2026-10-11（第三轮归档）。

- **背景**：evalA 单槽互斥（`eval:A`）：一单几十秒–几分钟里，其它 it 的 evalA 点击一律 409
  「evalA 已在运行」——「连点多个 it、串行执行」的诉求落空；回执只在小面板顶部一闪，体感=无反应。
- **备选与否决**：前端重试队列（忙就等一会儿再 POST）——否，队列是操作状态不是画面状态（§2.5），
  刷新 / 多标签 / 两个面板（Hero 与指标表）会各排一份，服务端仍在 409 里空转。
- **决定**：排队住唯一启动点 `server/eval-a-run.ts`：忙时返回「已排队（前面 N 个）」、子进程退出自动
  接棒；`eval:A` 从第一单持有到**队列排空**（补评/导入侧看到的「忙」语义不变）；同 (课, iter, baseline)
  去重；上限 8（满 ⇒ 响亮 409）；路由 busy/full → 409、spawn 类失败 → 500。按钮侧不改判据
  （干活 / 排队的两种回执都按 ok 保 busy；「读数自动回填」口径收进服务端那一句话）。
- **违反后果**：把排队挪回前端、或忙时静默丢单 ⇒ 刷新即丢队、两面板各排一份，单槽事实漂出服务端。

### §2026-10-13-console-no-black-window（2026-10-13，用户两次报障：「启动 trainer/hub 时，有几个命令行黑窗一闪而过」→ 修完仍剩三个）

- **背景 / 机制（本机实测，环境无关判据）**：黑窗**不是**组件自己弹的 —— `spawnBg` 一直带
  `detached + windowsHide`。真规则是**传递性**的：

  | 父进程的控制台 | 子进程 spawn | 子进程拿到的控制台 |
  |---|---|---|
  | 有（继承隐藏 console） | 裸 spawn | 继承 ⇒ 无新窗口 |
  | **无控制台**（`windowsHide`/`detached` 出来的进程都是这种） | 裸 spawn | **Windows 给它新建一块可见控制台 ⇒ 黑窗** |
  | 无控制台 | `windowsHide: true` | 无控制台（`GetConsoleWindow()=0`） |

  判据 = 子进程自报 `GetConsoleWindow()` + `IsWindowVisible()`（「conhost 计数」**区分不了**
  隐藏/可见，别再用它）。⇒ 训练组件（detached 起出来的）再往下生的**孙子进程**照样弹窗。

- **三处真身**（逐条对得上 `tmp/trainer-cluster.log` 启动那 30 秒）：`remote/code_snapshot._git_head`
  的 `git rev-parse`（打包快照，启动必走）· `common/instance_lock._win_cmdline_cim` 的 `pwsh`
  （锚核验，`ensure` 会调两次：先比指纹、再写元数据；`_win_cmdline_wmic` 同病）·
  `tools/lib/node-upgrade` 默认 runner 的 `git`（`resolveUpgradeBranch`）。全部补 `POPEN_NO_WINDOW`
  / `windowsHide: true`。同类漏网一并补：`hub/smoke_loopback`、`hub/tunnel_ab_probe`、
  `remote/{deliver_proc,worker_proc}`、`tools/**` 19 个文件 29 处（含 `tools/sim/eval-course-ckpt`、
  `tools/sim/m1-eval` 那条 `bash` 与 `sim-pool` 的 `wmic`/`pwsh` 负载探测）。

- **为什么不能只查直连子进程**：`windowsHide` 的语义是「**没有控制台**」（不是「有但隐藏」），
  所以每个父进程都得自己带旗标 —— 链上任何一环漏了都会弹窗，`tools/**` 这种「被 python 起、
  又被门禁起」的公用工具是重灾区。

- **守门（两个扫描面，缺一不可）**：`dashboard/tests/no-console-window.test.ts`（`dashboard/src/**`）
  + `tests/no-console-window-tools.test.ts`（`tools/**`）。都是**文本层**扫描：剥注释与字符串字面量 →
  括号配平取实参 → 缺 `windowsHide` 即红。已知豁免逐条列在用例里（`opts.repoRoot` = 注入式
  runner 的调用点，旗标加在默认实现里）。

- **违反后果**：新写的 spawn 漏 `windowsHide`（或 `subprocess.*` 漏 `POPEN_NO_WINDOW`）⇒ 在无控制台的
  父进程下每个子进程弹一块黑窗抢焦点；⚠ 另一条纪律：`bun run format`（裸 `oxfmt`）是**全仓**格式化，
  会把 `curricula/*.jsonc`、`tests/fixtures/*.json`、`tests/golden/*.json` 一起重排（实测 `reward_golden.json`
  一次少 15 万行）——**只对 staged 文件跑，或改完立即 `git restore` 非本次文件**。

### ⚠ §2026-10-17-console-no-black-window-reprobe（**上面那张机制表被实测推翻**，用户第三次报障）

- **用户报障（第三次）**：「启动 hub 时，有一个命令行黑窗闪过。这个问题修过几轮了，想个办法根除！」
- **复测方法（可复算，`nn-training/tools/console_window.py probe`）**：起一个**确认无控制台**的
  父进程（`CREATE_NO_WINDOW`；子进程自报 `GetConsoleWindow()==0` 已验证），在里面**逐形态** spawn，
  同时用 8ms 采样枚举桌面上**可见顶层窗口**（口径同下文的 `GetConsoleWindow()+IsWindowVisible()`，
  取差集）。窗口存在 100ms 级也能抓到（实测每例 130–188 次采样）。
- **实测矩阵（本机 Windows 11 / CPython 3.12 / PowerShell 7 / git-for-windows）**：

  | 形态（父进程**无控制台**） | 裸 spawn（不带任何旗标） |
  |---|---|
  | `python -c sleep` | **无新窗口** |
  | `cmd.exe /c` | **无新窗口** |
  | `shell=True`（走 cmd） | **无新窗口** |
  | `.bat`（cmd 承载） | **无新窗口** |
  | `pwsh -Command` | **无新窗口** |
  | `bun --version` | **无新窗口** |
  | `git rev-parse`（裸 **与** 带 `CREATE_NO_WINDOW` 两档） | **无新窗口** |

  ⇒ **「无控制台的父进程 + 裸 spawn ⇒ Windows 新建可见控制台」这条不成立**（至少对"可见顶层窗口"
  这个判据不成立）。`CreateProcess` 的默认是**继承**父的控制台；父没有 ⇒ 子也没有（不会自动新建）。
  那次 §2026-10-13 的结论很可能是**靠 conhost 进程数**推出来的，而那份材料自己就写着
  「conhost 计数区分不了隐藏/可见，别再用它」——两份判据打架时以**窗口**为准。
- **因此**：`1` 「再补一处旗标」这个方向**没有证据支撑**，黑窗另有来源（未定案）。抓现行的工具：
  `nn-training/tools/console_window.py watch <秒数>` —— 跑着它去点「启动 hub」，它会按**创建瞬间**打印新窗口
  （类名/标题/pid/宿主进程）与新建进程（含父进程）。定案前不要再按旧机制表补旗标。
- **本次仍然落地的两件事**（价值独立于上面的结论）：
  ① `common/code_sentinel.py` 的哨兵子进程从裸 `subprocess.run` 收敛到 `common.proc.run_capture`
  （唯一捕获原语，旗标在一份实现里）；`remote/offline_boot.py` 的同源副本就地补旗标；
  `trainer/collect_only.py` 手写的 `0x08000000` 改成 `popen_kwargs()`（手写魔数无人能 grep）。
  ② **python 侧终于有了结构守卫**：`nn-training/tests/test_no_console_window_py.py`
  （AST 判据：旗标 / 已知安全包装 / 模块内本地包装递归一层；白名单 = 旗标定义处，豁免 = 云机-only
  六个文件且逐条写理由）。2026-10-13 那次只补 TS 两个面、python 只补了 6 个文件**没有守卫**，
  这正是「修过几轮还会犯」的结构形状。
- **顺带记一笔**：`nn-training/tests/test_no_console_window_matrix.py`（运行期矩阵）**不能**当
  "链上无漏"的证据 —— 它现在恒绿，因为在无控制台进程里跑本仓的 spawn 入口本来就**不会**产生可见
  窗口（上表）。它的价值只剩「真机正向证据：代表性入口不产生窗口」，别拿它冒充回归网。

## 附：本文件旧编号对照（拆分前 `docs/nn.progress.md` 的 § 号）

旧 §28→§1 · 旧 §29→§2 · 旧 §64→§3 · 旧 §73→§4 · 旧 §82→§5 · 旧 §87→§6 · 旧 §88→§7 · 旧 §91→§8 · 旧 §122→§9 · 旧 §138→§10
