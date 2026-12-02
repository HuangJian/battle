/** state-view.ts — /api/state 主视图组装。 */
import path from 'path'
import { pidAlive } from '../../core/net'
import { tmpCourseDir } from '../../core/paths'
import { entryForCourse, loadRegistry } from '../../core/registry'
import { type BcPointerView, type ConsoleStateView, type MetricsView } from '../../web/view'
import { courseEnabled, enabledCoursesByOpenOrder, isBcCourse } from '../../stack/courses'
import { evalboardEnabled } from '../../core/feature-flags'
import { loadConsoleState } from '../actions'
import {
  resolveCfTunnel,
  resolveEpochMult,
  resolveRolloutSrc,
  resolveSamplingFmt,
  resolveSlim,
} from '../../stack/specs'
import { readCourseMetrics } from './course-metrics-read'
import { readArchived } from './archive'
import { loadConfigSafe } from './config'
import { courseFacts, discoverCourses, effectiveCourse } from './courses'
import { getErrorSummary } from './error-registry'
import { buildLoopQueueView } from './loop-queue'
import {
  buildOfflinePushView,
  buildOverview,
  buildWorkerRegistry,
  getHubAdmin,
  peekHubHolds,
  sharedTrainerAlive,
} from './overview'
import { detectPpoQueueStall } from './ppo-queue'
import { readTunnelAbRuns } from './tunnel-ab'
import { buildGateHaltView } from '../../stack/gate-halt'
import { collectLoopCompletes } from './loop-complete'
import { readLogTail } from './logs'
import { bcPointerFromLedgerTail } from './ledger'
import { readClusterSnapshot } from '../bundles/snapshot'
import {
  consoleWatched,
  getFirstPaintSnapshot,
  getFleetProbes,
  getSlowSnapshot,
  peekFleetProbes,
} from './snapshot-refresher'
import { resolveTrainerHeartbeat } from '../../core/trainer-heartbeat'

export interface BuildStateOptions {
  /** **首帧**（2026-10-25）：结构先上屏、探测后台刷新。见 `getFirstPaintSnapshot`。
   *
   *  只有页面首帧（SSR / 启动时的监督回执）该开它；`/api/state` 轮询不开——那一路要
   *  真值，且冷探测已在首帧被丢进后台了（在飞的算会被这一路 await 到）。
   *  开着它时 `probesPending` 会告诉 UI「探测列是未知，不是离线」。 */
  firstPaint?: boolean
}

export async function buildStateView(
  courseOverride?: string,
  opts: BuildStateOptions = {},
): Promise<ConsoleStateView> {
  const cfg = loadConfigSafe()
  const firstPaint = opts.firstPaint === true
  // 首帧的「后台起跑」过空闲闸：没人看时（启动后没人开页 / 关页两分钟后）不把探测丢回后台。
  // 首帧路径本身永远是毫秒级的；`warm` 只决定「要不要顺手暖下一帧」。
  const warm = firstPaint && consoleWatched()
  const state = loadConsoleState()
  // 封存读面只解析一次：`discoverCourses` 要按它排除已封存课，返回体也要它 ⇒ 同一份结果
  // 复用，别让 `/api/state` 每拍对同一批 manifest `JSON.parse` 两遍。
  const archivedList = readArchived()
  const courses = discoverCourses(500, new Set(archivedList.map((a) => a.course)))
  const course = courseOverride || effectiveCourse(state, courses)
  // 收官横幅（2026-10-03，plan/dashboard-banner-global §4.1）：共享 trainer 在跑时，逐课读账本尾
  // 派生「训练已完成」——**全局按课成列**（收官是终态、无动作、不会自愈；只弹当前课 = 不切课看不到）。
  //  · 判活是**全局一个事实**（`trainingLoop` 是共享组件，`scopeOf` 恒 `''`），不逐课探组件；
  //  · 课程清单 = 已开课 ∪ 查看课程（同 `harvestTrainingCourseActuals` 的成本闸：tmp 下几十门
  //    历史课的账本都在盘上，逐拍全扫是浪费）；查看课无条件并入 ⇒ 「切到那门课就能看到」零回归。
  const trainerEntry = entryForCourse(loadRegistry(), 'trainingLoop', '')
  const loopAlive = !!trainerEntry && pidAlive(trainerEntry.pid)
  // 逐课账本尾**只读一次**：收官判据（`collectLoopCompletes`）与 BC 的 epoch 指针读的是
  // 同一批行，每拍读两遍纯浪费。命中缓存即复用（键 = 课程名，值 = 本拍的尾行）。
  const tailCache = new Map<string, string[]>()
  const ledgerTail = (c: string): string[] => {
    const hit = tailCache.get(c)
    if (hit) return hit
    const lines = readLogTail(path.join(tmpCourseDir(c), 'training_log.jsonl'), 1000).lines
    tailCache.set(c, lines)
    return lines
  }
  const loopCompletes = collectLoopCompletes(
    [...courses.filter((c) => courseEnabled(c)), course],
    loopAlive,
    ledgerTail,
  )
  // 机群级两笔冷探测互不依赖，**并行起跑**：慢快照里的节点 ping（~1.5s）与 hub 观测面
  // （`buildOverview`/`buildWorkerRegistry` 里的 ~1.2s）。串行时它们是相加的——冷启动/
  // 动作后的第一帧实测 2.8s → 并行后 ~1.5s（2026-09-22）。下面三处 await 同一个
  // 单飞 promise（缓存键同为全局），不会多探一次。
  //
  // ★ 2026-10-03（plan/dashboard-reload-perf R1）：贡献度缩略**不再**在这里算（它挂在
  //   `getFleetProbes` 的 SWR 值里，`computeFleetProbes` 顺手产出）；但 hub 探测的**提前起跑**
  //   保留——下面 `buildOverview`/`buildWorkerRegistry` 仍要它，去掉就丢掉这半秒重叠。
  //  ★ 首帧（2026-10-25）：hub 观测面是 1.2–1.5s 的探测——首帧不等它。逐课接管事实
  //    （`holds`）也只读缓存窥视：拿得到就用，拿不到就**不下结论**（`holdsKnown = false`，
  //    这一帧不出 PPO 滞留红条——「不可知」不许冒充「滞留」）。
  const holds = firstPaint ? peekHubHolds() : null
  const holdsKnown = !firstPaint || holds !== null
  const hubProbe: Promise<Awaited<ReturnType<typeof getHubAdmin>> | null> = firstPaint
    ? Promise.resolve(null)
    : getHubAdmin(cfg, course)
  void hubProbe.catch(() => undefined) // 真 await 在下面；这里只防「无人接手」的 rejection
  if (warm && holds === null) void getHubAdmin(cfg, course).catch(() => undefined)
  const slow = firstPaint
    ? await getFirstPaintSnapshot(cfg, course)
    : await getSlowSnapshot(cfg, course)
  const { components, nodes, localNode, phase, pushFleet } = slow
  /** 本帧的探测列仍是未知（首帧结构壳）——不能画成「离线」。 */
  const probesPending = slow.probesPending === true
  let metrics: MetricsView = { available: false, iters: [] }
  if (course) {
    try {
      // 读历史可回退备份（live ⇒ mirror ⇒ archive）；动作面仍只认 tmp（plan §3.3）。
      const m = await readCourseMetrics(course)
      if (m.source !== 'none') {
        metrics = {
          available: true,
          iters: m.rows,
          // 配对裁判：同趟 eval_log 扫描的副产品，纯读，失败即 null 不阻断 state。
          pairedReferee: m.pairedReferee,
          source: m.source,
        }
      }
    } catch (e) {
      metrics = { available: false, iters: [], error: e instanceof Error ? e.message : String(e) }
    }
  }
  // ★M4（plan/worker-type-dispatch-model §3-M4）：这条红条（≥5min 无认领）不再按
  //   「离线课」关闭——**接管（hold live）**才是它该安静的理由：被接管的课，它的 PPO job
  //   本来就该没人领（派发被 hold 闸压住，见 §1.2-6）。判据换成 hub 的 hold 事实（与面板
  //   同一次探测：`hubProbe` 已在上面起跑，这里 await 不会多探一次）。
  const hubForStall = await hubProbe.catch(() => null)
  const holdLive = course ? hubForStall?.holds[course]?.state === 'live' : false
  // 接过管（或这一帧还不知道接没接管）⇒ 不出「≥5min 没人领」红条。
  const ppoQueueStall =
    course && holdsKnown && !holdLive
      ? detectPpoQueueStall(path.join(tmpCourseDir(course), 'remote-jobs'))
      : null
  // 多课程并行总览 + push worker 登记 + 调度器队列（2026-09-18/R2c-3）：三个面各有一处
  // catch——观测面坏掉（无 hub / 账本不可读 / 只读 CLI 起不来）只该让那一块显空态
  // （视图自带 error 交 UI 显因），不该把整页 /api/state 带崩。
  //
  // 顺序：调度器队列**先算**——「哪几门课在训」的判据就是它的行（调度器存活 ∧ 该课未收官，
  // 2026-09-19 / R3-5：共享 trainer 之后 registry 里不再有每课条目，按课查存活是假事实），
  // 而总览与课程 select 高亮都要这份名单。代价：冷启动时多串一次（队列视图有 10s TTL，
  // 总览/worker 登记有 5s TTL，稳态下两者都在缓存里）。
  const trainerAlive = sharedTrainerAlive()
  //  ★ 首帧：调度器队列要起一个只读 python（毫秒～亚秒级）——不等它，丢后台。
  let loopQueue: Awaited<ReturnType<typeof buildLoopQueueView>> | null = null
  if (firstPaint) {
    if (warm) void buildLoopQueueView(trainerAlive).catch(() => null)
  } else {
    loopQueue = await buildLoopQueueView(trainerAlive).catch(() => null)
  }
  // 「在训课程」= **已开课**的课程（`tmp/<课>/training-enabled.txt`）。
  //
  // ★ 判据换过两次，两次都是事故驱动的（2026-09-20）：
  //   ① 旧口径「共享 trainer 在跑 ∧ 队列未收官」——它回答的是「进程在不在推进」，
  //      而不是「哪几门课被放进了课程表」；进程没跑时已开课的课会从顶上消失（而它明明
  //      在课程表里，一起进程就该跑）；
  //   ② 更早的「有账本 = 在训」——tmp/ 下每门历史课都有账本，**一启动共享 trainer 就
  //      把 21 门历史课一起拉起来跑**（用户报障原话：「界面显示一堆课程正在训练」）。
  // 开课标记是训练侧（`loop_plan.enabled_courses`）与 hub（`_course_dir_live`）用的**同一个**
  // 闸：控制台只是把同一份事实读出来上屏（不再自己推算一份，两份必然漂开）。
  //
  // ★ 顺序 = **开课顺序**（2026-10-18 用户报障：「在训课程 pill 变来变去」）。不取 `courses`
  //   的现序：那是 `discoverCourses` 按账本 mtime 新→旧排的，而账本每跑一轮就写——多门课并行
  //   时 pill 行每拍重排。开课标记只在开课那一刻写一次 ⇒ mtime = 开课时刻，固定不动。
  const training = enabledCoursesByOpenOrder(courses)
  // ★2026-11-12：BC 课的进度指针（侧栏「最近训练」/ 顶部 pill / 课程矩阵 / 课程管理页的读数
  //   单位是 **epoch**，不是轮）。候选 = 已开课 ∪ 查看课程 ∪ 最近几门（侧栏取前 5；多留三门余量）
  //   ∪ **全部 BC 课**：管理页列全课表，历史 BC 课不在前 8 里，但那一页的指针列也要 `ep`。
  //   非 BC 课不进表（客户端见 `bcProgress[course]` 才把读数换成 `ep`）——账本尾行走上面的
  //   逐拍缓存，与收官判据读的是同一批行。
  const bcProgress: Record<string, BcPointerView> = {}
  const bcCandidates = new Set([...training, ...(course ? [course] : []), ...courses.slice(0, 8)])
  for (const c of courses) if (isBcCourse(c)) bcCandidates.add(c)
  for (const c of bcCandidates) {
    if (!c || !isBcCourse(c)) continue
    bcProgress[c] = bcPointerFromLedgerTail(ledgerTail(c))
  }
  // 课程生命周期事实（2026-09-20：进程与课程解耦后，顶部「训练」入口与在训 pill 行的判据）。
  // 两个判据各自只有**一个**事实源，不在这里发明第三份：
  //  · enabled = **开课标记**（`training-enabled.txt`）——训练侧 `enabled_courses` 与 hub
  //    `_course_dir_live` 的同一个闸。「有账本」**不是**在训判据（每门历史课都有账本：
  //    拿它当判据的后果就是一启动共享 trainer 就把 21 门历史课拉起来跑）；
  //  · paused = 暂停意图（与调度器卡片的「暂停」共用同一份契约）。
  const courseLifecycle = course
    ? {
        enabled: training.includes(course),
        paused: (loopQueue?.rows ?? []).some((r) => r.course === course && r.pausedIntent),
      }
    : null
  //  ★ 首帧：三个观测面都挂在 hub 探针上（1.2–1.5s）——全不等，起跑后给 null。
  //    非首帧照旧（热路径命中同一份 5s 缓存，不新增网络）。
  const [overview, workerRegistry, offlinePush] = firstPaint
    ? (() => {
        if (warm) {
          void buildOverview(cfg, courses, course, training).catch(() => null)
          void buildWorkerRegistry(cfg, course).catch(() => null)
          void buildOfflinePushView(cfg, course).catch(() => null)
        }
        return [null, null, null] as const
      })()
    : await Promise.all([
        buildOverview(cfg, courses, course, training).catch(() => null),
        buildWorkerRegistry(cfg, course).catch(() => null),
        // 离线 push 派发器读面（W6-3）：与上面两面共用同一份 5s 探测缓存，不新增网络。
        buildOfflinePushView(cfg, course).catch(() => null),
      ])
  // 首页缩略（plan/worker-contribution-view W3b → plan/dashboard-reload-perf R1）：与
  // `/api/pool` **同一模块**的 compactSummary 输出（同一份聚合的裁剪，不是第二份计算）——
  // 但**产地在后台**：`computeFleetProbes` 顺手算好挂在 SWR 缓存值里，这里只读。
  //
  // ★ 2026-10-03（本 plan 的 R1）：此前这里**裸调** `aggregateNodeHistory()` + `buildContributionView()`，
  //  每请求付 walk 37ms + PPO 8.8–100ms，每 30s 一次 1s 级同步冷算（冷算重建 116MB ⇒
  //  JSC 堆高水位 ⇒ 周期 GC 全停）——页面重载 ~10s 的直接来源。裸调还违反了 WC-plan §1.3
  //  「新聚合挂既有 SWR，不新增第二个缓存层」；`fleetProbeCache` 单条目（机群级、course 不是键）
  //  就是那个「既有 SWR」，`getSlowSnapshot` 内部同款。
  //  观测面坏掉不得把 /api/state 带崩 ⇒ 整段 try（与旧行为一致）。
  let contributionBrief: ConsoleStateView['contributionBrief'] = null
  // 每台工作盘此刻在干什么（plan/dashboard-ppo-live-rows）：与 brief **同一拍**的产物
  // （`computeFleetProbes` 里同一次 `peekHubAdmin()`），只是分栏装——brief 那份要逐字可对账。
  let ppoWorkerLive: ConsoleStateView['ppoWorkerLive'] = null
  // 本机磁盘水位（plan/self-node-disk-alert）：源 = 同一份 `getFleetProbes`（它已经在逐节点
  // ping，磁盘只是 ping 响应体里的加法字段 ⇒ 零新增探测），**只读缓存值**——
  // 不得在这里裸调 `/v1/pool` 那条 `fetchSelfStatus`（4s 超时 + 模块私有，违反本段 R1 结构闸）。
  let selfDisk: ConsoleStateView['selfDisk'] = null
  //  ★ 首帧：只读缓存值（`peek`）。没有就给 null（缩略/告警不渲染——「不可知」≠「零」），
  //    同时起一次真算给下一帧。非首帧照旧等（SWR：热路径本来就是同步返回）。
  if (firstPaint) {
    const probes = peekFleetProbes()
    if (probes) {
      contributionBrief = probes.contributionBrief
      ppoWorkerLive = probes.ppoWorkerLive
      selfDisk = probes.nodes.get('self')?.disk ?? null
    } else if (warm) {
      void getFleetProbes(cfg).catch(() => undefined)
    }
  } else {
    try {
      // 缩略口径住在产物处 `computeFleetProbes`（snapshot-cache.ts）：24h 滚动窗（用户 2026-10-03）
      // + 采样 top-3 / PPO 全列（两侧 N 分开给）——这里只读缓存值，不裸调聚合（R1 结构闸）。
      const probes = await getFleetProbes(cfg)
      contributionBrief = probes.contributionBrief
      ppoWorkerLive = probes.ppoWorkerLive
      // self 行缺席（节点停用/未探）或旧 agent 无字段 ⇒ null ⇒ 告警坞**不出条目、不推算**。
      selfDisk = probes.nodes.get('self')?.disk ?? null
    } catch {
      contributionBrief = null
      ppoWorkerLive = null
      selfDisk = null
    }
  }
  // 组件错误登记表的**轻量投影**（plan/component-error-registry §4.5，告警坞第 9 类）。
  // ★ 只读登记表的 **SWR 缓存值**（`error-registry.getErrorSummary()`）——**不在此裸探 hub**
  //   （探测只在 `snapshot-refresher` 那条独立 10s 节拍上；本段 R1 结构闸：请求路径零网络）。
  let errors: ConsoleStateView['errors'] = null
  try {
    errors = getErrorSummary()
  } catch {
    errors = null // 登记表坏掉 ⇒ 不出汇总条（不可知 ≠ 没报错）
  }
  // 集群代码快照（plan/cluster-code-snapshot 的 P2）：组件卡上贴一枚「本次会话跑的是哪份代码」。
  // 只读元数据（`bundles/snapshot.ts`，永不抛）——读不到 ⇒ null（UI 不画徽章，不假装有一份）。
  // 它是**机群级**事实（与查看哪门课无关），故不进任何按课键控的缓存。
  const snap = readClusterSnapshot()
  const codeSnapshot: ConsoleStateView['codeSnapshot'] = snap
    ? {
        sha12: snap.sha256.slice(0, 12),
        sha256: snap.sha256,
        zip: snap.zip,
        packedAtEpoch: snap.packedAtEpoch,
        anchorKind: snap.anchorKind,
        anchorPid: snap.anchorPid,
        anchorAlive: snap.anchorAlive,
      }
    : null
  return {
    time: new Date().toISOString(),
    course,
    // 首帧的探测列是未知（不是离线）：structural 字段都已就位，探测列由后台补。
    ...(probesPending ? { probesPending: true } : {}),
    // 首页 BC/RL 区互斥分流（2026-09-14）：isBc = 查看课程是否 *.bc.jsonc 课程。
    isBc: isBcCourse(course),
    // evalBoard 功能开关（2026-10-05，R4；plan/dashboard-memory-evalboard-off）：与 isBc 同机制
    // 服务端 stamp —— 客户端据它决定是否挂载 EvalSummary（`src/web/**` 不得 import 开关模块）。
    evalboardEnabled: evalboardEnabled(),
    activeCourse: state.activeCourse || state.course || course,
    courses,
    // 逐课盘上事实（课程管理页 /courses）：活体 / 开课标记 / 课程文件 / 最后写入。
    // 纯 stat（不递归、不多读一字节）——几十门课毫秒级，故不进球探测缓存（那层是给秒级
    // 的 ping/聚合用的，挪过去只会让「刚停课」这种动作要等一个重算周期才上屏）。
    courseFacts: courseFacts(courses),
    // 已封存课程：只读 `archive/courses/*/archive-manifest.json`（不扫盘、不解压）——
    // 与 `courses` 互斥（封存课已在 discoverCourses 里按 manifest 排除）。
    archived: archivedList,
    // 在训（= **已开课**）课程：课程 select 的多课高亮、顶部 pill 行、总览的「在训」列
    // 与门禁动作开关**同源**——一处判据修三次才会三处各说各话，故只在这里算一次。
    trainingCourses: training,
    // BC 课的 epoch 指针（只有 BC 课在里面；RL 课客户端照旧读 `it`）。
    bcProgress,
    overview,
    workerRegistry,
    offlinePush,
    loopQueue,
    courseLifecycle,
    components,
    nodes,
    localNode,
    // push 执行面（机群级）：登记节点 + hub_push（缺省开）+ 逐节点探活——不再按课程键控，
    // 也不再需要「trainer 是否以 push 在跑」这层判断：登记即候选，唯一一条派发路（2026-09-19）。
    pushFleet,
    // 共享 trainer 心跳（plan/single-resident-trainer §2）：`null` = 不可知（不做判断、不上屏）。
    trainerHeartbeat: resolveTrainerHeartbeat(),
    modes: {
      stream: Number(cfg.rl.stream ?? 0),
      doubleBuffer: Number(cfg.rl.double_buffer ?? 0),
      precollectEarly: Number(cfg.rl.precollect_early ?? 0),
      // M1：当前**生效**的隧道选项（单隧道 ⇒ 只有 rl.* > 缺省 http2/4）——
      // UI 显示它，避免「以为改了其实没改」。
      cfProtocol: resolveCfTunnel(cfg).protocol,
      cfEdgeIp: resolveCfTunnel(cfg).edgeIp,
      // M2：协议瘦身开关的当前**生效**值（per-course > rl.* > 缺省 on）——
      // UI 显示它，避免「以为改了其实没改」。
      slim: resolveSlim(cfg, course),
      // M3：rollout 执行位置的当前**生效**值（per-course > rl.* > 缺省 local）。
      rolloutSrc: resolveRolloutSrc(cfg, course),
      // 2026-11-20：全局采样格式（rl.corpus_fmt_mode > 缺省 auto）——首页「采样格式」toggle 的当前值。
      samplingFmt: resolveSamplingFmt(cfg),
      // 2026-12-02：全局 epoch 倍数（rl.epoch_mult_mode > 缺省 auto）——首页「PPO worker」
      // 块头 select 的当前值；null = auto（听 notebook 的 CFG.epoch_mult）。
      epochMult: resolveEpochMult(cfg),
    },
    // ★M4：`courseRolloutSrc`（逐课 rollout 源快照）已删——它存在的唯一理由是「意图 /
    //  hub 模式 / rl-config 三个源可能没对齐」的漂移徽标，而今天「这门课归谁」只有一个
    //  真源（hub 的 hold，每课行随 `/admin/queue` 一起来）。`modes.rolloutSrc` 保留：那是
    //  开课弹窗要显示/预填的**查看课程**生效值（纯读，不参与任何判据）。
    metrics,
    // M1 隧道 A/B：与课程账本无关（探针结果落 tmp/），故不分课程、纯只读。
    tunnelAb: readTunnelAbRuns(),
    phase,
    cloudHalts: state.cloudHalts ?? {},
    // 门禁停机模式平台开关（2026-10-01）：意图读平台文件、实际读训练侧回执。
    // 纯读两份小 JSON（毫秒级）；读不了各自降级（观测面坏不得把 /api/state 带崩）。
    gateHalt: buildGateHaltView(),
    ppoQueueStall,
    loopCompletes,
    contributionBrief,
    ppoWorkerLive,
    selfDisk,
    errors,
    codeSnapshot,
  }
}
