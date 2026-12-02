/** types.ts — training 工具链共享类型（配置 / 登记 / 监督进程）。 */

/** rl-config.json 的 nodes 条目（rollout 节点）。 */
export interface NodeConf {
  id: string
  url: string
  authKey: string
  concurrency: number
  enabled: boolean
  /** GPU push 节点（DECISIONS §340 补充 4：URL 指向其 worker_server 隧道）。
   *
   *  ★ **课程任务与 worker 节点正交**（2026-09-19 用户口径：「所有 worker 都可能接到在训的
   *  课程任务，不管它是哪个课程的」）：节点只登记一次，谁接到活由部署（`rl.hub_push` + hub
   *  队列）决定。`local_push` 标记已删除——本机伪节点与那套「一键本机 push」在 R3-7 全部退场
   *  （启动时由 `pruneLegacyCourseKnobs` 连同按课程的指针一并清理）。 */
  gpu_push?: boolean
  /** **离线 push** 节点（`kind=offline_push` 自注册；plan/push-mode-notebooks §3.2）。
   *
   *  与 `gpu_push` 同构：都是「能力键」，hub 的两条派发腿各按自己的键挑机器。停用后 hub 会
   *  停止向它拉结果并释放它抢占的课程（`hub/offline_push.py::_worker_registered`）。 */
  offline_push?: boolean
  /** 云机**自注册**的条目（DECISIONS §2026-10-10-goalnn-rollout-node-auto-register）：
   *
   *  hub 的 `/admin/nodes/register` upsert 时打上；`managed` 不为真的条目云机不许覆盖（hub 侧 409）。
   *  这三个键都由 hub 写、控制台**只读**（`nodes.ts` 的启停/并发编辑整份回写时会原样带过）。 */
  managed?: boolean
  /** 节点自报的「环境-通道」口径（如 `colab-t`），与 worker 名同域；仅排障用。 */
  label?: string
  /** 上一轮**干净收工**的时刻（hub `unregister` 写入，ISO 本地时间）：
   *
   *  下次注册时 hub 据此恢复 `enabled=true`；会话进行中被控制台停用的条目**没有**这个标记，
   *  因而不会被云机顶掉（`enabled` 归控制台）。 */
  unregistered_at?: string
}

/** 课程配置块（plan multi-course-parallel-training §1.3）。
 *  slot = 槽位（只决定本机 push 端口）；workers/local_slots = 本机并发配额。
 *
 *  ★ **课程不携带任何传输/节点指针**（2026-09-19）：删掉了 `push_node_url`、
 *  `remote_transport`、`remote_hub_url`、`hub_push`。它们是「把**这门课**钉到某条路 /
 *  某台机器」的耦合——课程定义任务，worker 节点提供算力，二者正交。旧值由
 *  `stack/course-knobs.ts::pruneLegacyCourseKnobs` 在启动训练时清理。 */
export interface CourseConf {
  slot?: number
  workers?: number
  local_slots?: number
  /** 本课隧道协议覆盖（M1；缺省 = 用 rl.cf_protocol）。 */
  cf_protocol?: CfProtocol
  /** 本课隧道边缘 IP 版本覆盖（M1；缺省 = 用 rl.cf_edge_ip）。 */
  cf_edge_ip?: CfEdgeIp
  /** 本课协议瘦身覆盖（M2；缺省 = 用 rl.slim）。数字域：python 侧 `_d("slim",1)`
   *  只认 1/0（`--remote-slim` 是 `type=int, choices=(0,1)`）。 */
  slim?: 0 | 1
  /** 本课 rollout 执行位置覆盖（M3；缺省 = 用 rl.rollout_src，再缺省 local）。字符串域，
   *  与 python `--rollout-src` 的 choices 同字面量（`auto` = 按配置解析）；`Retired` 只作
   *  存量盘上的容忍读（★M2/M4）。 */
  rollout_src?: RolloutSrcMode | RolloutSrcRetired
  /** ★M2 已退役：旧「离线段长声明」（与 `rollout_src:'run'` 配对）。今天只剩一个读者——
   *  `--export-bundle` 的终点（控制台导出腿自带 `--run-iters -1`，不读这里）。
   *  盘上残留值由训练侧容忍读（映射 local + 一行 WARN）与 M6 一次性清理收尾。 */
  run_iters?: number //  ── 共享 trainer 的**机器侧旋钮**（2026-09-19 / R3-5）──────────────────────────
  //  一个进程服务所有课程 ⇒ 「这门课怎么跑」不能是那个进程的命令行参数（只有一份）。
  //  住这里而**不能**住 `curricula/*.jsonc`：这些是**机器侧**旋钮（描述「这台机器怎么跑」）；
  //  实验设计（如止损 `kickstart_burn`/`paired_kill`、门 `gates`）住课程文件、随腿入库
  //  （D14 混训拒收判 `corpus_fp`，不判课程文件字节；义理修订 2026-10-02）。
  //  读面：python `trainer/loop_serve.py::apply_course_machine_overrides`（开课时施加）。
  //  传输/节点指针**不在**这里（课程与 worker 节点正交）。
  //
  //  ★ 2026-09-21 删掉 `remote_degrade_after`（plan/accident.plan.md §3）：单一 PPO 路径下
  //  「就近降级到本机算」这个档位不存在（loop 没有计算能力，无人认领就等着，永不自己算）。
  //  旧 rl-config 里的残留值由 `pruneLegacyCourseKnobs` 清掉。
  //  ★ 2026-10-01 删掉 `gate_halt_mode`（plan/gate-halt-platform-level）：门禁停机模式
  //  升成**平台级**单开关（`tmp/gate-halt.json` + 控制台顶部开关，缺省 halt、可带 until
  //  到点自动回落）——它回答的是「有没有人在盯盘」，不是「这门课怎么跑」。旧值无读者，
  //  由 `pruneLegacyCourseKnobs` 开课时清掉。
  //  ★ 2026-10-02 删掉 `kickstart_burn` / `paired_kill`（止损块，plan/burn-rule-in-course-file
  //  第二刀 P1）：它们描述「这条腿的判据」= 实验设计，已随腿进 `curricula/*.jsonc`
  //  （解析期强校验 + restart-only），rl-config 这份无读者——旧值由
  //  `pruneLegacyCourseKnobs` / `pruneNoiseCourses` 清掉。
}

/** cloudflared 隧道协议（M1，plan/remote-wire-remediation §3）：
 *  `http2` = TCP/443（**缺省，推荐**）——国内 ISP 对 QUIC(UDP/443) 做 QoS 降质是
 *  实测病灶（重启复位、数轮内再劣化的状态化限速签名）；
 *  `quic` = UDP/443（cloudflared 自身缺省）；
 *  `auto` = 不传 `--protocol`，逐字节回到旧行为（A/B 的对照组）。 */
export type CfProtocol = 'http2' | 'quic' | 'auto'
/** cloudflared 边缘 IP 版本（M1）：`4`（缺省）/ `6` / `auto`（不传旗标）。 */
export type CfEdgeIp = '4' | '6' | 'auto'
/** 协议瘦身开关（M2，`plan/remote-wire-remediation.plan.md` §1.4 的回退开关）。
 *
 *  **双域**（有意为之，别"统一"掉）：UI / console-state / HTTP body 用 `'on'|'off'`
 *  （跟 CfProtocol 一样的字符串域，UI 直接用）；rl-config 里必须落成 `1|0` —— python
 *  侧 `--remote-slim` 是 `type=int, choices=(0,1)`，写字符串会让训练启动直接报错。
 *  换算只允许走 `slimToCfg()`（dashboard 侧）一个入口。 */
export type SlimMode = 'on' | 'off'

/** 采样/语料格式（2026-11-20；控制台首页「采样格式」三档 toggle）。
 *
 *  `auto` = 各课自己的 `corpus_fmt`（今天的默认行为；课程文件说了算）；
 *  `full` / `replay` = **全局强制**（压过课程请求，训练侧每轮边界生效）：
 *  `replay` 省网络传输体积（网络差时选），`full` 省 PPO worker 重建语料的时间
 *  （网络好且样本量不大时选）。与 `python worker.config_file.CORPUS_FMT_MODES`
 *  逐字同源，写盘落在 `rl.corpus_fmt_mode`，两侧同一域（无需换算）。 */
export type SamplingFmtMode = 'auto' | 'full' | 'replay'

/** 控制台「epoch 倍数」全局档的合法值（`rl.epoch_mult_mode`），`auto` = 不写键。
 *
 *  与 python `worker.config_file.EPOCH_MULT_CHOICES` 逐字同源：加档必须同时改两处
 *  （dashboard 用 `<select>` 的挡位，python 用它收脏值）。注意 `1` **不等于** auto：
 *  auto 听 notebook 的 `CFG.epoch_mult`，`1` 是「压成 1 遍」。 */
export const EPOCH_MULT_CHOICES: readonly number[] = [
  0.5, 0.8, 1, 1.5, 2, 2.5, 3, 4, 5, 6, 7, 8, 9, 10,
]

/** rollout 执行位置（M3，`plan/remote-wire-remediation.plan.md` §5）。
 *
 *  `local` = 本机采样（历史行为，整轮口径逐字节不变）；
 *  `node` = 本轮**整轮上云**（节点 bun 跑 exporter 产 shard + 跑 PPO，kind=iter job）；
 *  `auto` = 不表态，交给训练侧按 `courses.<课>.rollout_src` > `rl.rollout_src` 解析
 *  （缺省仍是 local）。与 python `choices=("auto","local","node")` 同域——
 *  与 `SlimMode` 不同，这里**不需要**域换算（两侧都是字符串）。
 *
 *  ★M4：域里的旧值 `run` 已剔除（它是 `RolloutSrcRetired`）——写面（开课弹窗 / route
 *  白名单）只接受这三个活值；读面由 `resolveRolloutSrc` 把退役值映射成 `local`，
 *  与训练侧容忍读（`loop_transport._note_retired_source`）逐字同口径。 */
export type RolloutSrcMode = 'local' | 'node' | 'auto'

/** 已退役但必须**容忍读**的 rollout 源（与 python `loop_transport.ROLLOUT_SRCS_RETIRED`
 *  逐字同源）：`run` = 「整段上云」的旧声明，随离线模式（M2）退役。
 *
 *  读到它的地方按 `local` 处理（训练侧映射 + 一行 WARN；控制台 `resolveRolloutSrc` 同映射）；
 *  **不得**再用它写盘（route 白名单已拒）；存量盘上残留由 M6 一次性清理收尾。
 *
 *  ★原本还有一个 `TrainMode`（`'online' | 'offline'`）类型——M4 随模式语义整个删掉：
 *  今天「这门课归本机还是归云机」由 hub 的 hold 事实回答（云机 claim 成功 + 有进度才建立），
 *  开课不再指定模式。 */
export type RolloutSrcRetired = 'run'

/** rl-config.json（本工具链只消费 nodes + rl + courses 块，其余键原样保留）。 */
export interface RlConfig {
  version: number
  nodes: NodeConf[]
  rl: {
    hub_port: number
    agent_port: number
    remote_token: string
    remote_hub_url?: string
    /** 每课 hub 隧道 URL（P3：hub 与隧道每课独立；单键 remote_hub_url 保留兼容读）。 */
    remote_hubs?: Record<string, string>
    torch_threads?: number
    local_slots?: number
    /** 隧道协议（M1；缺省 http2）与边缘 IP 版本（缺省 4）——`auto` = 旧行为。 */
    cf_protocol?: CfProtocol
    cf_edge_ip?: CfEdgeIp
    /** 协议瘦身（M2；缺省 1 = 开）。数字域，见 `SlimMode` 注释。 */
    slim?: 0 | 1
    /** 全局采样格式（缺省 = auto，即听课程自己声明）。见 `SamplingFmtMode`。 */
    corpus_fmt_mode?: SamplingFmtMode
    /** 全局 epoch 倍数（缺省 = auto，即听 notebook 的 `CFG.epoch_mult`）。数字域，
     *  白名单见 `EPOCH_MULT_CHOICES`；训练侧每轮发布 PPO job 时重读。 */
    epoch_mult_mode?: number
    /** rollout 执行位置（M3；缺省 = local，即本机采样）。字符串域，见 `RolloutSrcMode`
     *  （`Retired` 值只作存量容忍读）。 */
    rollout_src?: RolloutSrcMode | RolloutSrcRetired
    /**
     * hub 中介 push 派发（2026-09-18；缺省 = 关）。
     *
     * 打开时 hub-server 多带 `--push --push-config <rl-config>`：它按队列顺序把 job 推给
     * 登记在册的 `gpu_push` 节点（周期 `/ping` 探活、超时回落队首换 worker）。训练侧仍住在
     * `rl.hub_push` 的课程级覆盖下（`courses.<课>.hub_push`）——两侧同一个键名是故意的：
     * 「push 要不要经 hub」是部署事实，不该在面板与训练循环各写一遍。
     */
    hub_push?: boolean
    [key: string]: unknown
  }
  /** per-course 槽位/配额（唯一事实来源；console-state 不存这些）。 */
  courses?: Record<string, CourseConf>
  [key: string]: unknown
}

/** 受管组件（registry 分文件账本的键）。 */
export type Component = 'selfNode' | 'hubServer' | 'cloudflared' | 'localWorker' | 'trainingLoop'

/** 单组件登记条目（PID 账本 + 可选元数据）。 */
export interface RegistryEntry {
  pid: number
  /** 进程启动时刻（epoch ms，控制台 spawn 时写入）。
   *
   *  变更检测的补集：内存里的 watch 表（`core/reload.ts`）一重启控制台就丢，
   *  而「这个进程早于最后一次改码」只能靠**启动时刻 vs 哨兵 mtime** 判
   *  （`runningStaleCode`）——没有它，接管时只能把在跑进程当成「就绪」基线，
   *  旧码从此永不更换（2026-09-20 事故）。缺席 = 旧条目/手工起的进程（按旧码处理）。 */
  startedAt?: number
  /** 进程入口（监督重启/变更检测用）。 */
  entry?: string
  course?: string
  /** 槽位（§1.4 重建契约：重启时必须知道自己占哪槽）。
   *  **一切受管组件都恒 0/缺省**（hubServer / cloudflared / trainingLoop / localWorker 的实例
   *  不属任何单门课——判据 `registry.componentScope`）；槽位算术如今只服务**课程配置**
   *  （`courses.<课>.slot` → push 端口），不再用于受管进程。 */
  slot?: number
  url?: string
  log?: string
  metrics?: number
  /** hub 的 jobRoot（§1.4 重建契约：重启不得用全局状态猜课程目录）。 */
  jobRoot?: string
  /** trainingLoop 的 push 节点 URL（REMOTE_PUSH_NODE 重启注入）。 */
  pushNodeUrl?: string
  /** 启动模式：控制台 trainer 编排（pull/push/local）或 'remote'（冒烟预演）。 */
  mode?: 'pull' | 'push' | 'local' | 'remote'
  /** 本进程启动时实际生效的隧道选项（M1；复用判定用它检测「改了选项没生效」）。 */
  cfProtocol?: CfProtocol
  cfEdgeIp?: CfEdgeIp
  /** 本进程启动时 `--url` 指向的回源地址（M2；复用判定用它检测「代码改了但旧隧道还在拨旧地址」）。
   *  必须带具体主机字面量（`http://127.0.0.1:<port>`）：`localhost` 在 Go 里会解析成 `::1`，
   *  而 hub 只绑 v4 ⇒ 回源恒 refused ⇒ CF 回 502。缺席 = 旧条目（按「未知」重启一次并补记）。 */
  originUrl?: string
  /** 非正常退出记录（§380 exit-watchdog 写入；UI/API 展示退出原因）。 */
  error?: string
  exitAt?: string
}

/** registry.json：全部组件条目（缺省组件 = 未启动）。
 *
 *  多课程形状（plan §1.4，P1b）：五个组件键各有一份 `Record<course, Entry>`（**表**按课程，
 *  但 hubServer / cloudflared / trainingLoop / localWorker 四条是**共享**实例，槽恒 `''`；
 *  谁按课程看 `registry.componentScope`，不要看表名）。
 *  旧扁平单键（`hubServer`/…）**已在 P5 移除**（R2）：类型里不再声明，唯一读点是
 *  `registry.ts::migrateFlatCourseEntries` 的一次性搬迁（把旧条目搬进 per-course 表再删键），
 *  写入路径不再产生扁平键（`saveComponent` 只服务 selfNode）。
 *  枚举一律走 `registry.ts::registryComponents()`（三元组），不要直接按 key 枚举账本对象。 */
export interface Registry {
  /** 单例（agent 全局一份）。 */
  selfNode?: RegistryEntry
  /** per-course 键（P1b 起唯一写入路径）。 */
  hubServers?: Record<string, RegistryEntry>
  cloudflareds?: Record<string, RegistryEntry>
  localWorkers?: Record<string, RegistryEntry>
  trainingLoops?: Record<string, RegistryEntry>
}

/** 旧扁平账本键（P1–P4 的历史形状）——**仅**供 `registry.ts` 的一次性搬迁读取（R2）。
 *  任何其它代码不得读它：编译期把它们挡在 `Registry` 之外，正是为了不留读兼容后门。 */
export type LegacyFlatRegistry = Partial<
  Record<'hubServer' | 'cloudflared' | 'trainingLoop', RegistryEntry>
>

/** 需要**整树停止**的组件（stop / 全部停止 / 监督重启三处共用，实现见 net.ts::killPidTree）。
 *
 *  只有「自身还带一个子进程监督器」的组件在内：localWorker 跑的就是云端那条
 *  `remote.worker` 入口——父 `supervise_worker` + 子 `worker_loop`（子进程 60s 心跳续租、
 *  长期轮询 hub 抢 job）。只杀父进程 = 留一个继续抢 job 的孤儿，「随时启停」形同虚设。
 *  其余组件都是单进程，不进此集合（默认 False 路径行为不变）。 */
export const COMPONENT_KILL_TREE: ReadonlySet<string> = new Set(['localWorker', 'trainingLoop'])

/** 受管进程的描述（spawn + 监督 + 变更检测的统一载体）。 */
export interface ProcSpec {
  /** registry 键（selfNode/hubServer/...）。 */
  key: Component
  /** 展示名。 */
  name: string
  /** 命令行（argv[0] = 可执行文件）。 */
  cmd: string[]
  cwd?: string
  /** 追加到子进程 env（在 process.env 之上）。 */
  env?: Record<string, string>
  /** stdout/stderr 直写的日志文件。 */
  log: string
  /** 健康检查（就绪判定）；监督循环周期性调用。 */
  healthy: () => Promise<boolean>
  /** 可选：就绪前先确认**这个新 pid 真的持有它要独占的资源**（目前都是端口）。
   *
   *  为什么健康检查不够（2026-09-17 事故）：端口上的**旧僵尸**也能答健康检查——新进程
   *  bind 失败（EADDRINUSE / python 的双监听守卫）时它早已死，但僵尸的 200 会被记成
   *  「新进程已就绪」：控制台报成功、账本记新 pid，而实际服务的是旧进程；监督器同理会把
   *  僵尸的 200 当成「重启成功」。二者都只对「独占端口的组件」有意义，故用可选字段。 */
  ownsResource?: (pid: number) => Promise<boolean>
  /** 可选：**组件自报 pid**（「换代后是谁在服务」的第二事实源，2026-10-10 selfNode 账本陈旧事故）。
   *
   *  为什么需要它：账本只能记「控制台 spawn 的那个 pid」，而 agent 的 `/v1/restart` 交接
   *  （父进程 spawn detached 子进程后退出）由**控制台之外**的调用方触发（trainer 的 M8 主动升级
   *  / `tools/dist_upgrade_cli.py` / 手工 curl）；而「端口占用者」这条既有来源在 Windows 上可能
   *  给不出归属（`netstat -ano` 的 LISTENING 行 PID 0，逐 socket）。两条来源同时失效时账本永不
   *  收敛：UI 报「已退出」而服务好好的（现场：账本 8340、真身 21300、达标 10/10）。
   *
   *  返回 null = 问不到（超时 / 未应答 / 字段缺失）——**不得**据此判死；调用方只在「另有证据说明
   *  它还活着」时才来问它（`exit-watchdog` 先过健康检查与端口占用者）。不要用 `healthy` 兼职：
   *  那个的语义是「就绪/健康」，这个的语义是「账本上该记哪个 pid」。 */
  probePid?: () => Promise<number | null>
  /** 变更检测哨兵文件（mtime 变了 = 该进程运行的代码已更新）。 */
  sentinels: string[]
  /** 归属课程（多课监督以 (key, course) 为单位；空串 = 无课程）。 */
  course?: string
  /** 停止/重启时是否连**整棵进程树**一起杀（默认 false = 只杀登记的那个 PID）。
   *  true 只给「自身还带着一个子进程监督器」的组件（localWorker 跑云端同款
   *  `remote.worker`：父进程 supervise_worker + 子进程 worker_loop）——只杀父进程会
   *  留下继续轮询 hub 抢 job 的孤儿，停止/重启就形同虚设。 */
  killTree?: boolean
}
