/** route.ts — POST 动作路由（唯一动作入口，转到 server/actions 各处理器）。 */
import { closeSync, existsSync, mkdirSync, openSync, readFileSync, rmSync, writeFileSync } from 'fs'
import path from 'path'
import { loadConfig } from '../../core/config'
import { log, warn } from '../../core/log'
import { courseSourceOf } from './course-source'
import { NN_TRAINING, REPO_ROOT, loopControlPath, tmpCourseDir } from '../../core/paths'
import type { CfEdgeIp, CfProtocol, Component, RolloutSrcMode, SlimMode } from '../../core/types'
import {
  ActionError,
  type ActionResult,
  autoOfflineHandoff,
  busy,
  clearBcResume,
  releaseBcExclusive,
  jobIdError,
  markCloudHaltRecovered,
  openCourse,
  redoPpo,
  registerPushWorker,
  releaseCourseHold,
  rebuildCodeSnapshot,
  reloadPushWorkers,
  restartComponent,
  removePushWorker,
  setCoursePaused,
  setEpochMult,
  setMode,
  setNodeConcurrency,
  setNodeEnabled,
  setSamplingFmt,
  smokeComponent,
  smokeTrain,
  startComponent,
  startPreset,
  stopAll,
  stopComponent,
  stopCourse,
  triggerCloudHalt,
  unfreezeJob,
  upgradeOnlineNodes,
} from '../actions'
import {
  abortEvalBatch,
  enqueueProbeRun,
  iterFromCkpt,
  startLadder,
  stopLadder,
} from '../eval-board'
import {
  exportBusyReason,
  exportStatusLine,
  launchTaskBundleExport,
  readTaskBundleStatus,
  taskBundleInfo,
} from '../bundles'
import { runRunPythonAsyncModule } from '../run-python'
import { launchEvalA } from '../eval-a-run'
import { launchEvalBc } from '../eval-bc-run'
import { isEpochMultChoice, isSamplingFmt } from '../../stack/specs'
import { hubCancelJob } from '../../stack/hub-admin'
import { ALL_COMPONENTS } from './component-meta'
import { loadConfigSafe } from './config'
import { setTempJobArchived } from './temp-jobs'
import { actionCtx } from './courses'
import { REPLAY_EXPORT_BUSY_KEY, REPLAY_EXPORT_MAX_GAMES, replayExportPaths } from './eval-games'

// ────────────────────────── 动作路由 ──────────────────────────

export interface PostBody {
  [key: string]: unknown
}

export function bodyStr(b: PostBody, k: string): string {
  const v = b[k]
  return typeof v === 'string' ? v : ''
}

function okResp(r: ActionResult, status = 200): Response {
  return new Response(JSON.stringify(r), {
    status,
    headers: { 'Content-Type': 'application/json; charset=utf-8' },
  })
}

export function errResp(message: string, status: number): Response {
  return okResp({ ok: false, message }, status)
}

/** 读接口（不是决策）：高频轮询/回读不能往决策日志里刷行。 */
const READONLY_ACTIONS = new Set(['getGateHaltMode', 'taskBundleStatus'])

/** **视图态动作**：改的是「操作员在看哪门课」或一次只读回读——不碰任何组件/节点/队列事实。
 *
 *  ★ 为什么单列一张表（2026-09-22，多课程并行切课要等几秒的最后一块）：`setCourse` 是
 *  **切课自己发出的动作**，只写 `console-state.course`；而 server.ts 此前对**所有**动作
 *  一律作废慢快照 + hub 观测面 ⇒ 切一次课就把机群级探测（节点 ping 1.5s + 共享 hub 探测
 *  1.2s）连同课程级快照一起丢掉，下一次 /api/state 必须冷算。也就是说：「切课要等几秒」
 *  有一半是切课这个动作自己造成的——作废缓存的动作和它保护的东西是同一个。
 *
 *  `getGateHaltMode` 同列：它是客户端每次切课时顺带的只读回读（POST 只是传输方式），
 *  返回一个标志文件的文本，快照里根本不含它。 */
export const VIEW_ONLY_ACTIONS: ReadonlySet<string> = new Set([
  'setCourse',
  'getGateHaltMode',
  // ★ 2026-10-15（J3，plan/offline-open-ended-iters-and-loud-export §3.3）：导出成败的**只读**回读。
  //   hub 在 `pending_export` 窗口里问它决定「还要不要重试」；面板用它显示红字。零副作用。
  'taskBundleStatus',
])

/** 动作是否要作废快照缓存（server.ts 的调用判据；见 `VIEW_ONLY_ACTIONS`）。
 *  纯函数，便于门禁用例直接钉住（不再靠「server.ts 里那一行还在不在」）。 */
export function invalidatesSnapshot(action: string): boolean {
  return !VIEW_ONLY_ACTIONS.has(action)
}

/** **动作结果落一行盘**（组件级决策的「操作面」；2026-09-20 用户指令）。
 *
 *  为什么这一行是必需的：盘上的证据只有「组件日志 + 账本」，而组件状态变化之前
 *  一定先有「有人点了什么」——但那件事以前只在终端滚屏 / UI 回执里存在。2026-09-20
 *  的教训：hub 被人工停掉后，盘上只剩「日志断在半分钟前 + 账本条目没了」，从证据里
 *  **分不出**「人工停的」与「自己死的」，只能反过来去问操作员。这一行就是那个因果。
 *
 *  失败走 `warn`（带 ⚠️）——「点了没成」与「点了成了」在日志里一眼可分。
 *  任何解析/写盘异常都不影响动作本身（日志不是关键路径）。
 */
async function logActionDecision(
  action: string,
  body: PostBody,
  resp: Response | null,
): Promise<void> {
  if (!resp || READONLY_ACTIONS.has(action)) return
  const who = [bodyStr(body, 'course'), bodyStr(body, 'component')].filter(Boolean).join('/')
  let ok: unknown = null
  let message = ''
  try {
    const parsed = (await resp.clone().json()) as { ok?: unknown; message?: unknown }
    ok = parsed?.ok ?? null
    message = typeof parsed?.message === 'string' ? parsed.message : ''
  } catch {
    /* 非 JSON 响应：只记 HTTP 状态码 */
  }
  const line =
    `[action] ${action}${who ? ` ${who}` : ''} → ${ok === true ? 'ok' : 'fail'}` +
    ` (HTTP ${resp.status})${message ? `: ${message}` : ''}`
  if (ok === true) log(line)
  else warn(line)
}

/** 解析/分发 POST /api/*。返回 null = 未匹配（调用方 404）。
 *
 *  ★ 出口只有一个，且**结果必落盘**（`logActionDecision`）：这是「谁在何时对什么
 *   做了什么」的唯一可靠来源（见上面那段理由）。新加动作自动继承，不需各自记得打日志。
 */
export async function routeAction(action: string, body: PostBody): Promise<Response | null> {
  const resp = await dispatchAction(action, body)
  await logActionDecision(action, body, resp)
  return resp
}

/** 需要**课程活体工作区**的动作（备份课一律 409「无活体」）。
 *
 *  判据不是「名字听起来像改状态」，而是「这个动作是否读写 `tmp/<课>/`」：备份课在 UI 里
 *  可见（读数要能看），但起课/停课/导出/导入/评估都必须有活体；散在每个 case 里迟早漏一个。
 *  为什么在分发层做：plan/course-metrics-persistence §3.3 / 评审 F6。
 *  `setCourse` 不在此列——它只切视图，是读。
 *
 *  ★ `openCourse` **也不在此列**（2026-10-20 用户报障：`无活体：y26-shotmix 只有备份数据
 *  （tmp 已无该课），不能执行 openCourse`）：它是活体工作区的**创造者**（账本 / remote-jobs /
 *  开课标记都是它写的），不是消费者——把它放进闸里，tmp 被清理过、只剩备份的课就被死锁：
 *  越需要开课，越被「没有活体」拒绝，而 plan 明确支持同名课重开（live 优先，旧数据留备份库）。
 *  它的前置检查本来就在 `openCourse` 内部（课程文件存在性 + 锁身份 + 意图文件健康），
 *  不需要这道闸代劳。
 *
 *  ★ **组件启停/启动编排/组件冒烟/平台开关也不在此列**（2026-10-20 用户报障：
 *  `无活体：y26-dmg ... 不能执行 stop`）。trainer / hub / 隧道 / 本机 worker 都是**共享**
 *  进程（一个进程服务所有课程，见 `SHARED_COMPONENTS`），课程 tmp 只是它们碰巧在用的数据；
 *  课程被清理不该让进程停不下来（反之亦然）。「训练进程与课程正交」是 2026-09-20 进程/课程
 *  解耦的既有口径：`start`/`stop`/`preset`/`smoke` 的 handler 都不消费 ctx.course 的活体
 *  工作区，`setMode` 写的是全局 `rl.*`。plan §3.3 里要闸的是**课程级** stop（本文件的
 *  `stopCourse`）——实现曾把同名的组件 `stop` 一起闸了，是同一类「闸住了不该闸的」错误。 */
const COURSE_MUTATING_ACTIONS = new Set([
  'smokeTrain',
  'stopCourse',
  'setCoursePaused',
  'evalA',
  'evalBcEpoch',
  'evalReplays',
  'evalProbeRun',
  'evalLadderStart',
  'evalLadderStop',
  'evalBatchAbort',
  'redoPpo',
  'archiveCourse',
  'exportTaskBundle',
  'cloud-halt',
  'cloud-resume',
  'releaseCourseHold',
  'unfreeze-job',
  'autoOfflineHandoff',
])

export function actionRequiresLive(action: string): boolean {
  return COURSE_MUTATING_ACTIONS.has(action)
}

/** 动作分发的内部实现（只被 `routeAction` 调用；落盘在那边统一做）。 */
async function dispatchAction(action: string, body: PostBody): Promise<Response | null> {
  const ctx = actionCtx(body)
  try {
    if (actionRequiresLive(action) && ctx.course) {
      const src = courseSourceOf(ctx.course)
      if (src === 'mirror' || src === 'archive') {
        return errResp(
          `无活体：${ctx.course} 只有备份数据（tmp 已无该课），不能执行 ${action}`,
          409,
        )
      }
    }
    switch (action) {
      case 'start': {
        const key = bodyStr(body, 'component') as Component
        if (!ALL_COMPONENTS.includes(key)) return errResp(`未知组件: ${key}`, 400)
        return okResp(await startComponent(key, ctx))
      }
      case 'stop': {
        const key = bodyStr(body, 'component') as Component
        if (!ALL_COMPONENTS.includes(key)) return errResp(`未知组件: ${key}`, 400)
        return okResp(await stopComponent(key, ctx.course))
      }
      // ---- 一键重启（plan/dashboard-orphan-adoption §6.2）：停旧 → 等端口 → 起新 → 账本 ----
      // 只给「身份不明」或「接管不安全」的现场用；正常已接管的组件不需要它（停止+启动即可）。
      case 'restart': {
        const key = bodyStr(body, 'component') as Component
        if (!ALL_COMPONENTS.includes(key)) return errResp(`未知组件: ${key}`, 400)
        return okResp(await restartComponent(key, ctx.course))
      }
      case 'stopAll':
        return okResp(await stopAll())
      case 'cloud-halt': {
        // 手动下发停机命令（§386 + S17）：按当前课程下发，任务照常分发。
        const reason = bodyStr(body, 'reason') || '手动下发停机命令'
        return okResp(await triggerCloudHalt(loadConfigSafe(), reason, ctx.course))
      }
      case 'cloud-resume': {
        // 停机条件消失（手动恢复）：本课 hub resume + recovered（灰横幅保留历史）。
        const clearReason = bodyStr(body, 'reason') || '手动恢复'
        return okResp(await markCloudHaltRecovered(loadConfigSafe(), clearReason, ctx.course))
      }
      case 'unfreeze-job': {
        // §4.1 毒包熔断的**人工解冻**（唯一的可逆口；重发刻意不解除冻结）。
        // job_id 形状先在路由层挡一次：它是**参数错误**（400），不是 busy（409）——
        // 判据与动作层同源（同一个 `jobIdError`）。
        const jobId = bodyStr(body, 'jobId')
        const badJob = jobIdError(jobId)
        if (badJob) return errResp(badJob, 400)
        return okResp(await unfreezeJob(ctx.course, jobId))
      }
      case 'temp-job-cancel': {
        // 临时任务（kind=script）的作废口（plan/temp-training-jobs §4.6）。语义照
        // redo-ppo 裁决：hub 对在飞（已租出）的活回 409，这里把原话带回，不替它强杀。
        const jobId = bodyStr(body, 'jobId')
        const badJob = jobIdError(jobId)
        if (badJob) return errResp(badJob, 400)
        const cfg = loadConfigSafe()
        return okResp(
          await hubCancelJob(
            String(cfg.rl?.remote_hub_url ?? ''),
            String(cfg.rl?.remote_token ?? ''),
            jobId,
          ),
        )
      }
      case 'temp-job-archive': {
        // 归档/恢复临时任务：**只写展示标记**（总览 pill 隐藏），不删记录、日志、产物。
        // 不要和作废混：作废改 hub 队列事实，归档只改「操作员还看不看这一行」。
        const jobId = bodyStr(body, 'jobId')
        const badJob = jobIdError(jobId)
        if (badJob) return errResp(badJob, 400)
        const archived = body.archived !== false
        try {
          setTempJobArchived(jobId, archived)
        } catch (e) {
          const message = e instanceof Error ? e.message : String(e)
          return errResp(message, message.includes('不存在') ? 404 : 400)
        }
        return okResp({
          ok: true,
          message: archived
            ? `[${jobId}] 已归档（仅从总览隐藏；记录/日志/产物保留，可在临时任务面板恢复）`
            : `[${jobId}] 已恢复（重新显示在总览）`,
        })
      }
      case 'smoke': {
        const key = bodyStr(body, 'component') as Component
        if (!ALL_COMPONENTS.includes(key)) return errResp(`未知组件: ${key}`, 400)
        return okResp(await smokeComponent(key, ctx))
      }
      case 'smokeTrain':
        return okResp(await smokeTrain(ctx.course))
      case 'preset': {
        // 启动训练（2026-09-19 起只有一条编排：selfNode → hubServer → trainer）。
        // 执行面不再是「模式」：由 rl.hub_push + 登记节点推出来（`remoteExecutionFace`）。
        // M1：隧道选项白名单——非法值 400，不静默落库。
        const cfProtocol = bodyStr(body, 'cfProtocol')
        const cfEdgeIp = bodyStr(body, 'cfEdgeIp')
        if (cfProtocol && !['http2', 'quic', 'auto'].includes(cfProtocol)) {
          return errResp(`未知隧道协议: ${cfProtocol}（只接受 http2|quic|auto）`, 400)
        }
        if (cfEdgeIp && !['4', '6', 'auto'].includes(cfEdgeIp)) {
          return errResp(`未知边缘 IP 版本: ${cfEdgeIp}（只接受 4|6|auto）`, 400)
        }
        // M2：协议瘦身回退开关（同白名单写法）——`'on'|'off'` 是 UI 域，落库时换算成 1|0。
        const slim = bodyStr(body, 'slim')
        if (slim && !['on', 'off'].includes(slim)) {
          return errResp(`未知瘦身开关: ${slim}（只接受 on|off）`, 400)
        }
        // ★ 课程级选项（trainMode / rolloutSrc / remoteDegrade）**已迁到「开课」**
        // （2026-09-20：进程启动不再为某门课写配置）——还往这里发就是一条静默无效的承诺，
        // 所以响亮拒绝并指路，而不是默默丢掉。
        for (const k of ['trainMode', 'rolloutSrc'] as const) {
          if (body[k] !== undefined) {
            return errResp(`${k} 是课程级选项，已迁到「开课」（openCourse）`, 400)
          }
        }
        // ★ §3（2026-09-21）：`remoteDegrade` **已删除**（不是搬走）——单一 PPO 路径下没有
        //   「降级本机」档位。旧客户端还可能发它：响亮拒绝（静默忽略 = 一条不会发生的承诺）。
        if (body.remoteDegrade !== undefined) {
          return errResp(
            'remoteDegrade 已删除：PPO 恒为「发布到 hub 队列 + 等 worker 认领」，' +
              '没有就地降级本机这一档（plan/accident.plan.md §3）',
            400,
          )
        }
        return okResp(
          await startPreset({
            cfProtocol: (cfProtocol || undefined) as CfProtocol | undefined,
            cfEdgeIp: (cfEdgeIp || undefined) as CfEdgeIp | undefined,
            slim: (slim || undefined) as SlimMode | undefined,
          }),
        )
      }
      // ---- 开课 / 停课（2026-09-20 用户指令：进程启动与课程解耦，课程生命周期独立入口）----
      case 'openCourse': {
        // ★M4（plan/worker-type-dispatch-model §3-M4，需求 2）：**开课不再指定模式**——
        // `trainMode` 请求字段整个退役。旧客户端（缓存的前端）还会带它：**响亮拒绝**，
        // 不静默忽略（静默 = 一条不会发生的承诺：用户以为开了离线课，而 hub 侧连模式
        // 都没有了）。
        if (body.trainMode !== undefined) {
          return errResp(
            'trainMode 已退役：课程不再区分在线/离线（接管由自主 worker 的 claim 建立）' +
              '——去掉该字段重新开课',
            400,
          )
        }
        // rollout 位置：与 python `trainer/loop_transport.py::ROLLOUT_SRCS` 同字面量域
        // （★M4：`run` 已随离线模式退役——它是 `ROLLOUT_SRCS_RETIRED` 的容忍读值，不再可写）。
        const rolloutSrc = bodyStr(body, 'rolloutSrc')
        if (rolloutSrc && !['auto', 'local', 'node'].includes(rolloutSrc)) {
          return errResp(
            `未知 rollout 位置: ${rolloutSrc}（只接受 auto|local|node；run 已随离线模式退役）`,
            400,
          )
        }
        // 起点权重来源（G4-①）：`{sourceCourse, it}`，服务端按 manifest 自解析路径
        //（客户端**不给路径**——给路径就是一条可被篡改的写面）。
        const seedRaw = body.seedFrom
        let seedFrom: { sourceCourse: string; it: number } | undefined
        if (seedRaw !== undefined && seedRaw !== null) {
          const o = seedRaw as Record<string, unknown>
          const src = typeof o?.sourceCourse === 'string' ? o.sourceCourse : ''
          const it = typeof o?.it === 'number' && Number.isInteger(o.it) ? o.it : NaN
          if (!src || !Number.isInteger(it)) {
            return errResp('seedFrom 需要 { sourceCourse: string, it: int }', 400)
          }
          seedFrom = { sourceCourse: src, it }
        }
        return okResp(
          await openCourse(ctx.course, {
            rolloutSrc: (rolloutSrc || undefined) as RolloutSrcMode | undefined,
            ...(seedFrom ? { seedFrom } : {}),
          }),
        )
      }
      case 'stopCourse':
        return okResp(await stopCourse(ctx.course))
      case 'setMode': {
        const key = bodyStr(body, 'key')
        const value = bodyStr(body, 'value')
        return okResp(await setMode(key, value))
      }
      case 'setSamplingFmt': {
        // 全局采样格式（auto|full|replay）：参数错 = 400（与 preset 的 cf*/slim 同口径；
        // 动作层还挡一道，直接调动作也不会写出脏值）。
        // 训练侧每轮边界重读 `rl.corpus_fmt_mode` ⇒ 无需重启，下一轮生效。
        const value = bodyStr(body, 'value')
        if (!isSamplingFmt(value)) {
          return errResp(`未知采样格式: ${value}（只接受 auto|full|replay）`, 400)
        }
        return okResp(await setSamplingFmt(value))
      }
      case 'setEpochMult': {
        // 全局 epoch 倍数（auto 或白名单挡位）：参数错 = 400（与 setSamplingFmt 同口径；
        // 动作层还挡一道，直接调动作也不会写出脏值）。
        // 训练侧每轮发布 PPO job 时重读 `rl.epoch_mult_mode` ⇒ 无需重启，下一轮生效。
        const value = bodyStr(body, 'value')
        const n = Number(value)
        if (value !== 'auto' && !isEpochMultChoice(n)) {
          return errResp(`未知 epoch 倍数: ${value}（只接受 auto 或白名单挡位）`, 400)
        }
        return okResp(await setEpochMult(value))
      }
      case 'getGateHaltMode': {
        // 门禁动作模式（2026-10-01 起**平台级**）：halt = 触发门禁时下发云端停机达令（缺省）；
        // notify = 只记录 verdict + 横幅提示，绝不停云机。
        //
        // 这是**只读探针**（脚本/curl 用）：模式的权威读面是 `/api/state.gateHalt`（意图 +
        // 回执两栏）——控制台 UI 不再走这个动作，也不再跟 course 走。
        const { readGateHaltIntent } = await import('../../stack/gate-halt')
        // okResp 的载荷是 ActionResult（ok/message/detail）——模式值走 message 回传，
        // 客户端据此校准开关（不为此扩 ActionResult 类型，避免污染所有动作返回值）。
        return okResp({ ok: true, message: readGateHaltIntent().intent?.mode ?? 'halt' })
      }
      case 'setGateHaltMode': {
        // 写平台意图 `tmp/gate-halt.json`；Python 侧每轮门判定读它 ⇒ 训练途中切换**立即生效**。
        // ★ 全平台生效（所有课程），`course` 参数已无意义——旧客户端还会带它，故只记一行，不拒。
        const mode = bodyStr(body, 'mode')
        if (mode !== 'halt' && mode !== 'notify') {
          return errResp(`未知门禁模式: ${mode}（只接受 halt|notify）`, 400)
        }
        if (ctx.course)
          log(`[gate-halt] setGateHaltMode 带 course=${ctx.course}：已废弃——门禁停机是平台级`)
        const { DEFAULT_GATE_HALT_HOURS, writeGateHaltIntent } =
          await import('../../stack/gate-halt')
        // 时长三态：缺省（未给）⇒ 8h；显式 null ⇒ 不限时；正数 ⇒ 那么多小时。
        // 「盯盘到什么时候」比「不限时」安全——忘了切回的时候，8h 自己回 halt。
        const rawHours = body.untilHours
        let hours: number | null
        if (rawHours === undefined) hours = DEFAULT_GATE_HALT_HOURS
        else if (rawHours === null) hours = null
        else {
          hours = Number(rawHours)
          if (!Number.isFinite(hours) || hours <= 0) {
            return errResp(
              `untilHours 需为正数或 null（不限时）: ${String(rawHours as string)}`,
              400,
            )
          }
        }
        // halt 恒不带 until（过期语义只对 notify 有意义）；notify + 不限时 ⇒ null。
        const until =
          mode === 'notify' && hours !== null ? Math.floor(Date.now() / 1000) + hours * 3600 : null
        const err = writeGateHaltIntent(mode, until, 'console')
        if (err) return errResp(`写平台开关失败：${err}`, 500)
        return okResp({
          ok: true,
          message:
            mode === 'notify'
              ? `notify（只提示，不下发停机令；${
                  until === null
                    ? '不限时'
                    : '到 ' + new Date(until * 1000).toLocaleString() + ' 自动回落 halt'
                }）——全平台所有课程`
              : 'halt（下发停机令）——全平台所有课程',
        })
      }
      case 'setCourse': {
        const { saveConsoleState, ActionError } = await import('../actions')
        const course = bodyStr(body, 'course')
        if (course) {
          // validateCourseArg 会 process.exit（CLI 语义）——控制台改抛 ActionError。
          const { existsSync } = await import('fs')
          const { curriculaDir } = await import('../../core/paths')
          const pathMod = await import('path')
          if (
            !existsSync(course) &&
            !existsSync(pathMod.default.join(curriculaDir(), `${course}.jsonc`)) &&
            !existsSync(pathMod.default.join(curriculaDir(), `${course}.bc.jsonc`))
          ) {
            throw new ActionError(
              `课程不存在: ${course}（curricula/ 下无同名 .jsonc/.bc.jsonc，或传已存在的课程文件路径）`,
            )
          }
        }
        saveConsoleState({ course })
        return okResp({ ok: true, message: `当前课程 = ${course || '(空)'}` })
      }
      case 'setNodeEnabled': {
        const id = bodyStr(body, 'id')
        const enabled = body.enabled === true || body.enabled === 'true'
        return okResp(await setNodeEnabled(id, enabled))
      }
      case 'setNodeConcurrency': {
        const id = bodyStr(body, 'id')
        const n = Number(body.concurrency)
        if (!Number.isFinite(n)) return errResp(`并发数非法: ${body.concurrency as string}`, 400)
        return okResp(await setNodeConcurrency(id, Math.round(n)))
      }
      // ---- 「全部升级」：在线采样节点统一 pull + restart（id 由前端按 ping 筛，后端再校验配置）----
      case 'upgradeOnlineNodes': {
        const ids = Array.isArray(body.ids)
          ? body.ids.filter((x): x is string => typeof x === 'string')
          : []
        return okResp(await upgradeOnlineNodes(ids))
      }
      // ---- GPU push worker 登记（2026-09-18）：回写 rl-config nodes[] + 叫醒 hub ----
      // （hub 观测面缓存的置空不在本层：动作后统一在 server.ts 与慢快照同时失效）
      case 'registerPushWorker': {
        return okResp(
          await registerPushWorker({
            id: bodyStr(body, 'id'),
            url: bodyStr(body, 'url'),
            authKey: bodyStr(body, 'authKey'),
            // 并发数缺省由 actions 侧填 1（不在这里编默认值，避免两处口径）。
            concurrency: body.concurrency === undefined ? undefined : Number(body.concurrency),
            enabled: body.enabled === undefined ? undefined : body.enabled !== false,
          }),
        )
      }
      // ---- 强制解除接管（plan §1.3 状态表；需求 8）：人到控制台把被接管的课踢下来 ----
      // ★M4：取代已退役的三颗模式钮（切离线/切换成在线/交还自动）。
      case 'releaseCourseHold':
        return okResp(await releaseCourseHold(bodyStr(body, 'course')))
      // ---- #8：清空 BC 课程级续训索引（只删别名；要求先暂停，见 actions/bc-progress）----
      case 'clearBcResume':
        return okResp(await clearBcResume(ctx.course))
      // ---- 2026-11-12：人工解除 BC 课程独占（落盘锁；不要求暂停，见 actions/bc-progress）----
      case 'releaseBcExclusive':
        return okResp(await releaseBcExclusive(ctx.course))
      // ---- B7：重打集群代码快照（只写 tmp/.code-snapshot；不重启进程）----
      case 'rebuildCodeSnapshot':
        return okResp(await rebuildCodeSnapshot())
      // ---- 自动离线交接（hub 反向调用：自主 worker 领走一门缺包/包旧的在训课之后）----
      // 这不是控制台客户端的动作：hub（python）POST `/api/autoOfflineHandoff`。
      // ★M4/F1：它现在**只导包**（不写意图、不写 rl-config、不推 hub）。
      case 'autoOfflineHandoff':
        return okResp(await autoOfflineHandoff(bodyStr(body, 'course')))
      // ---- 每课「暂停/恢复」意图（R2d 操作面）：写 tmp/loop-control.json，训练进程每拍读 ----
      // 缺 `paused` 字段 = 暂停（前端只传方向时不必再编一个布尔约定）。
      case 'setCoursePaused':
        return okResp(
          setCoursePaused(bodyStr(body, 'course'), body.paused !== false, loopControlPath()),
        )
      // ---- ★M3「重发本轮 PPO」意图（plan/ppo-job-lifecycle-ownership §4）：写
      // `tmp/<课>/redo-ppo.json`，训练进程每拍读（幂等，按 at 去重）——只写意图文件，
      // 不碰进程、不碰 hub（与 setCoursePaused 同一通道纪律）。`it` 缺省 0 = 当前轮。
      case 'redoPpo':
        return okResp(
          redoPpo(bodyStr(body, 'course'), body.it === undefined ? 0 : Number(body.it) || 0),
        )
      case 'removePushWorker':
        return okResp(await removePushWorker(bodyStr(body, 'id')))
      case 'reloadPushWorkers':
        return okResp(await reloadPushWorkers())
      case 'nodeSmoke': {
        const id = bodyStr(body, 'id')
        if (busy.has(`node:${id}`)) return errResp('该节点冒烟进行中', 409)
        const cfg = loadConfig()
        const node = cfg.nodes.find((x) => x.id === id)
        if (!node) return errResp(`节点不存在: ${id}`, 400)
        if (!node.enabled) return okResp({ ok: false, message: '节点已停用——先启用再冒烟' })
        const cCourse = ctx.course
        const cPath = path.join(tmpCourseDir(cCourse), 'weights.json')
        const weightsPath = existsSync(cPath)
          ? cPath
          : path.join(REPO_ROOT, 'tmp/ep60/battle2-p1bc/run/weights.json')
        if (!existsSync(weightsPath))
          return okResp({ ok: false, message: '无可用权重文件——无法 rollout 冒烟' })
        busy.add(`node:${id}`)
        try {
          const raw = readFileSync(weightsPath)
          const bytes = new Uint8Array(raw.byteLength)
          bytes.set(raw)
          const { rolloutSmokeNode, weightsFingerprint } = await import('../../stack/smoke')
          const { loadCourseStartLives } = await import('../iters')
          const wver = await weightsFingerprint(weightsPath)
          const passed = await rolloutSmokeNode(node, bytes, wver, loadCourseStartLives(cCourse))
          return okResp({
            ok: passed,
            message: passed ? `${id} rollout 冒烟通过` : `${id} 冒烟失败（明细见控制台服务日志）`,
          })
        } finally {
          busy.delete(`node:${id}`)
        }
      }
      case 'evalProbeRun': {
        // EvalBench §5.3：只写请求文件（runner 下窗物化为批）；派发期节点配置
        // 冻结——任一 node:* 动作进行中则 409（与 setNodeEnabled 共 busy 语义）。
        for (const k of busy) {
          if (k.startsWith('node:')) return errResp('节点配置调整中，稍后再触发评估批', 409)
        }
        if (busy.has('eval:probe')) return errResp('评估入队进行中', 409)
        const rungFrom = bodyStr(body, 'rung_from') || bodyStr(body, 'rung') || 'c4l1'
        const ckpt = bodyStr(body, 'ckpt')
        if (!ckpt) return errResp('缺少 ckpt（权重文件路径）', 400)
        const policy = bodyStr(body, 'policy') === 'god' ? 'god' : 'nn'
        busy.add('eval:probe')
        try {
          // D-b：iter 优先取显式入参，否则从 `weights.it<N>.json` 解析（不靠前端）。
          const iterRaw = Number(body.iter)
          const iter = Number.isFinite(iterRaw) && iterRaw > 0 ? iterRaw : (iterFromCkpt(ckpt) ?? 0)
          const r = enqueueProbeRun({
            course: ctx.course,
            rung_from: rungFrom,
            ckpt,
            requester: bodyStr(body, 'requester') || 'web',
            iter,
            policy: policy as 'nn' | 'god',
            ladder_pos: body.ladder_pos === undefined ? undefined : Number(body.ladder_pos),
            k_seq: body.k_seq === undefined ? undefined : Number(body.k_seq),
          })
          if (r.deduped) {
            return okResp({ ok: true, message: '评估请求已在队列（去重，不重复入队）' })
          }
          return okResp({
            ok: true,
            message: `评估请求已入队 ${r.req_id}（runner 下窗认领；训练忙碌时可本机运行 kick-once.py 手动执行）`,
          })
        } finally {
          busy.delete('eval:probe')
        }
      }
      case 'evalA': {
        // 课程设计评估（A 层）：用该 iter 权重跑与训练每 eval_every 轮相同的干净评估，
        // 写 tmp/<course>/eval_log.jsonl（与 EvalBoard B 层 evalProbeRun 无关）。
        // 唯一启动点在 server/eval-a-run.ts——「导入产物后自动评估」走的是同一个函数
        // （共享互斥键，否则两处会各起一个 evalA 写同一份 eval_log）。
        const ckpt = bodyStr(body, 'ckpt')
        if (!ckpt) return errResp('缺少 ckpt（权重文件路径）', 400)
        const iterRaw = Number(body.iter)
        const iter = Number.isFinite(iterRaw) && iterRaw > 0 ? iterRaw : (iterFromCkpt(ckpt) ?? 0)
        const r = launchEvalA(ctx.course, ckpt, iter)
        if (!r.ok) {
          // busy/full = 「等一等就有位置」（409）；spawn 类失败才是 500。
          return errResp(r.message, r.code === 'busy' || r.code === 'full' ? 409 : 500)
        }
        // 忙时不再拒：r.message 是「已启动」或「已排队（前面 N 个…）」——面板直接上屏。
        return okResp({ ok: true, message: r.message })
      }
      case 'evalBcEpoch': {
        // BC Epoch 表的逐 epoch 补评：只启动一次性 python，结果由账本 bc_eval 回填。
        if (!ctx.course) return errResp('缺少 course', 400)
        const it = Number(body.it)
        const epoch = Number(body.epoch)
        if (!Number.isInteger(it) || it <= 0) return errResp('it 必须为正整数', 400)
        if (!Number.isInteger(epoch) || epoch <= 0) return errResp('epoch 必须为正整数', 400)
        const r = launchEvalBc(ctx.course, it, epoch)
        if (!r.ok) return errResp(r.message, r.code === 'busy' ? 409 : 500)
        return okResp({ ok: true, message: r.message })
      }
      case 'exportTaskBundle': {
        // 任务包导出（`task-<课程>.zip`）：把整段剩余交给云机。真正的导出在 python 一侧
        // （run_rl --export-bundle）；这里只起进程 + 把产出文件信息回给面板。
        if (!ctx.course) return errResp('缺少 course', 400)
        // 互斥在 launchTaskBundleExport 里，靠**子进程退出**释放（导出是长任务）；
        // 30 分钟硬上界由 watchExportExit 兜底（超时 kill + 终态，见 plan/export-bundle-stall §3.1）。
        const r = launchTaskBundleExport(ctx.course)
        if (!r.ok) return errResp(r.message, 409)
        return okResp({
          ok: true,
          // ★ 2026-10-15（J3）：回执只承诺**已启动**（成败待定）——这句话以前是「任务包导出已启动」
          //   而下面写着「产物将落在 …」，而导出是 detached 子进程（拿不到退出码）⇒ 失败时那句
          //   「产物将落在 …」是**假承诺**（现场：面板说成功、盘上没有包）。权威成败在
          //   `tmp/<课>/export-status.json`（python 退出层写，`readTaskBundleStatus` 读）。
          message: `${r.message}——成败待定，看下方状态一行`,
          detail: [
            // 旧包作废是**这条腿的语义**（导出 = 重新打一份带当前代码的包），面板必须说出来：
            // 否则「重启后云机拉不到包」会被当成故障，而它是刻意等的。
            ...(r.invalidated
              ? ['旧任务包已作废（代码可能已变）——导出完成前云机取不到包（/offline/task-pack 404）']
              : []),
            `启动时的意图：产物将落在 ${taskBundleInfo(ctx.course).path}`,
            exportStatusLine(ctx.course),
          ],
        })
      }
      case 'taskBundleStatus': {
        // 导出成败的**只读**回读（零副作用）：权威落点就是 python 在退出层原子写的那份旁挂件
        // （`remote/bundle.py::write_export_status`；plan/offline-open-ended-iters-and-loud-export §3.3 J3）。
        //
        // 为什么要有这个端点：hub 的 `give_up` 与束末告警以前完全不知道「导出失败」，只能演成
        // 「一直在试」（而重试上界又是**进程内**记忆，重启即清零）⇒ 它必须能问到那份第一手事实。
        if (!ctx.course) return errResp('缺少 course', 400)
        const status = readTaskBundleStatus(ctx.course)
        // ★ 2026-10-22：`exporting` = **本课此刻有没有导出进程**。判据与「点导出」同源
        //   （`exportBusyReason`：进程内 busy 键 + 持久 `running`、且判过 PID 身份）。
        //   为什么必须给：hub 在 600s 节流窗里只能问这一个端点，而 `status:null` 既可能是
        //   「刚起、状态文件还没落」，也可能是「压根没起」——两种都压成 unknown 时，
        //   hub 只能对云机演「已经在导包了」（2026-10-22 22:33 现场：四门课全这么说，
        //   三门一个导出进程都没有）。`true/false` 之外的第三种情况（旧版本没这个字段）
        //   由 hub 侧按 `None` 处理，**不许当 false**。
        const exporting = exportBusyReason(ctx.course) !== null
        return new Response(
          JSON.stringify({
            ok: true,
            message: exportStatusLine(ctx.course),
            exporting,
            // `status` 为 `null` = **不可知**（还没跑完 / 被 kill / 旧版本）——不是成功。
            status:
              status === null
                ? null
                : {
                    ok: status.ok,
                    running: status.running,
                    stale: status.stale,
                    expired: status.expired,
                    elapsedSec: status.elapsedSec,
                    exitCode: status.exitCode,
                    reason: status.reason,
                    at: status.at,
                    iters: status.iters,
                    runIters: status.runIters,
                    pid: status.pid,
                  },
          }),
          { status: 200, headers: { 'Content-Type': 'application/json; charset=utf-8' } },
        )
      }
      case 'archiveCourse': {
        // 课程封存（plan/course-archive.plan.md）：把**已停**课程从 `tmp/<课>/` 搬成只读档案
        // （`biz/course_archive.py`）。顺序契约在 python 侧（建→校验→删），这里只是入口。
        //
        // ★ **默认只跑 `--dry-run`**：`apply` 必须显式给——最贵的错误是「删了才发现没搬成」，
        //   所以先看清单与字节账。★ 硬闸全在 python 侧（`marker + 新鲜` ⇒ 拒；**无 marker 但
        //   新鲜** ⇐ 停课只删 marker、不杀循环 ⇒ 默认也拒；`--force` 只越「陈旧 marker」与
        //   「无 marker 的新鲜目录」，不越「新鲜 marker」）：控制台不自己算一份判据，两处必然漂开。
        if (!ctx.course) return errResp('缺少 course', 400)
        const apply = body.apply === true
        const force = body.force === true
        const args = ['--course', ctx.course, '--json']
        if (apply) args.push('--apply')
        if (force) args.push('--force')
        const r = await runRunPythonAsyncModule('biz.course_archive', args, { timeoutMs: 600_000 })
        if (r.timeout) {
          return errResp('封存超时（进程已被杀）——先看 tmp/ 里目录有没有被动过', 504)
        }
        // 机器行是 stdout 的最后一个 `{…}`（cmd 汇总在前）
        const line = r.stdout
          .split('\n')
          .map((s) => s.trim())
          .filter((s) => s.startsWith('{'))
          .pop()
        let parsed: Record<string, unknown> | null = null
        try {
          parsed = line ? (JSON.parse(line) as Record<string, unknown>) : null
        } catch {
          parsed = null
        }
        if (!parsed) {
          return errResp(
            `封存命令没给出可解析的结果：${(r.stderr || r.stdout).trim().slice(-300) || `rc=${r.code}`}`,
            500,
          )
        }
        const refused = typeof parsed.refused === 'string' ? parsed.refused : ''
        if (refused) return errResp(refused, 409)
        const mb = (v: unknown): string =>
          typeof v === 'number' ? `${(v / 1_000_000).toFixed(1)} MB` : '—'
        const failed = Array.isArray(parsed.verify_failed) ? parsed.verify_failed.length : 0
        const detail = [
          `形态 ${String((parsed.form ?? '?') as string)} · 保留 ${String((parsed.kept ?? 0) as string)} 件 · 删除 ${String((parsed.deleted ?? 0) as string)} 件`,
          `保留 ${mb(parsed.bytes_kept_raw)} → ${mb(parsed.bytes_kept_stored)}（已存）· 释放 ${mb(parsed.bytes_freed)}`,
          ...(failed > 0 ? [`⚠ 校验失败 ${failed} 件 ⇒ 源目录未动`] : []),
        ]
        if (failed > 0) return errResp(`${ctx.course} 封存校验失败（源未动）`, 500)
        return okResp({
          ok: true,
          message: apply
            ? `${ctx.course} 已封存（档案：archive/courses/${ctx.course}/）`
            : `${ctx.course} 封存预演（--dry-run）完成——确认后再用 apply 真封存`,
          detail,
        })
      }
      case 'evalReplays': {
        // 导出 replay：确定性重放所选 eval 局 → .replay（biz/eval_replays_once.py；
        // 同 evalA 的 spawn-detached + 日志 + busy 互斥模式，弹窗轮询 /api/evalReplayJob）。
        if (!ctx.course) return errResp('缺少 course', 400)
        const iterRaw = Number(body.iter)
        if (!Number.isInteger(iterRaw) || iterRaw < 0) return errResp('iter 非法', 400)
        const wver = bodyStr(body, 'wver')
        if (!/^[0-9a-f]{16}$/.test(wver)) return errResp('wver 非法（需 16 位 hex）', 400)
        const gamesRaw = body.games
        if (!Array.isArray(gamesRaw) || gamesRaw.length === 0)
          return errResp('缺少 games（勾选至少一局）', 400)
        if (gamesRaw.length > REPLAY_EXPORT_MAX_GAMES)
          return errResp(`单次导出上限 ${REPLAY_EXPORT_MAX_GAMES} 局——请缩小勾选范围`, 400)
        const games: Array<{ stage: number; seed: number }> = []
        for (const g of gamesRaw) {
          const o = g as Record<string, unknown>
          const stage = Number(o.stage)
          const seed = Number(o.seed)
          if (!Number.isInteger(stage) || !Number.isInteger(seed) || stage < 0 || seed < 0) {
            return errResp('games 行非法（stage/seed 须为非负整数）', 400)
          }
          games.push({ stage, seed })
        }
        if (busy.has(REPLAY_EXPORT_BUSY_KEY)) return errResp('已有 replay 导出在进行', 409)
        busy.add(REPLAY_EXPORT_BUSY_KEY)
        // F4 闭合（串话归因，完成）：POST 受理成功时清掉旧 manifest ——
        // 保证「盘上有 manifest」此后只可能是本次导出成功写的。失败轮要求表里不出现。
        // 不能被此步吞（rmSync 404/readonly 等）：rmSync 抛 ⇒ 整次 POST 错（500），
        // 决不做「删不掉就照常起 python」——那样等於接受串话交付。
        rmSync(replayExportPaths(ctx.course).manifest, { force: true })
        const resolved = (await import('../../core/venv')).resolveVenvPython()
        const venvEntry =
          process.platform === 'win32'
            ? path.join(NN_TRAINING, '.venv', 'Scripts', 'python.exe')
            : path.join(NN_TRAINING, '.venv', 'bin', 'python3')
        const pyBin = existsSync(venvEntry) ? venvEntry : resolved.python
        const sitePackages = resolved.sitePackages
        // 2026-09-30（刀 6）：`eval_replays_once` 是**纯逻辑/训练栈**（`worker/`；刀 4 时在 `biz/`）——
        // 这是一条真 spawn 的路径，写错就是「导出 replay」静默找不到脚本。
        const script = path.join(NN_TRAINING, 'worker', 'eval_replays_once.py')
        const p = replayExportPaths(ctx.course)
        try {
          mkdirSync(path.dirname(p.gamesFile), { recursive: true })
          writeFileSync(p.gamesFile, JSON.stringify(games))
          const { spawn } = await import('child_process')
          mkdirSync(path.dirname(p.log), { recursive: true })
          const out = openSync(p.log, 'w')
          // 同 evalA：uv 跳板解析的基础解释器须 PYTHONPATH 挂 site-packages（pydantic）。
          const env = { ...process.env } as Record<string, string>
          if (sitePackages) {
            const prev = env.PYTHONPATH || env.PYTHONHOME || ''
            env.PYTHONPATH = prev ? `${sitePackages}${path.delimiter}${prev}` : sitePackages
          }
          const child = spawn(
            pyBin,
            [
              '-u',
              script,
              '--course',
              ctx.course,
              '--iter',
              String(iterRaw),
              '--wver',
              wver,
              '--games',
              p.gamesFile,
              '--out-dir',
              p.outDir,
              '--manifest',
              p.manifest,
              '--bun',
              'bun',
            ],
            {
              cwd: path.join(REPO_ROOT, 'nn-training'),
              detached: true,
              stdio: ['ignore', out, out],
              windowsHide: true,
              env,
            },
          )
          const release = (): void => {
            busy.delete(REPLAY_EXPORT_BUSY_KEY)
            try {
              closeSync(out)
            } catch {
              /* ignore */
            }
          }
          child.on('exit', release)
          child.on('error', release)
          child.unref()
          return okResp({
            ok: true,
            message: `replay 导出已启动（${games.length} 局，确定性重放 it${iterRaw} 的 eval）——弹窗自动跟踪进度；日志 tmp/${ctx.course}/replay-export.log`,
          })
        } catch (e) {
          busy.delete(REPLAY_EXPORT_BUSY_KEY)
          return errResp(e instanceof Error ? e.message : String(e), 500)
        }
      }
      case 'evalBatchAbort': {
        // P4 温和中止：只写 abort 请求；在途单元跑完即停（runner 消费后标 aborted）。
        const batchId = bodyStr(body, 'batch_id')
        if (!batchId) return errResp('缺少 batch_id', 400)
        try {
          const r = abortEvalBatch(batchId, bodyStr(body, 'requester') || 'web')
          return okResp({
            ok: true,
            message: r.deduped
              ? `中止请求已在队列 ${r.req_id}（去重）`
              : `已请求中止 ${batchId}（在途单元跑完即停，runner 下窗生效）`,
          })
        } catch (e) {
          return errResp(e instanceof Error ? e.message : String(e), 400)
        }
      }
      case 'evalLadderStart': {
        // R4 自动爬梯启动：只写 ladder_start 请求；推进由 console ticker 执行。
        for (const k of busy) {
          if (k.startsWith('node:')) return errResp('节点配置调整中，稍后再启动爬梯', 409)
        }
        const ckpt = bodyStr(body, 'ckpt')
        if (!ckpt) return errResp('缺少 ckpt（权重文件路径）', 400)
        const iterRaw = Number(body.iter)
        const iter = Number.isFinite(iterRaw) && iterRaw > 0 ? iterRaw : (iterFromCkpt(ckpt) ?? 0)
        const thRaw = Number(body.threshold)
        const threshold = Number.isFinite(thRaw) && thRaw > 0 && thRaw < 1 ? thRaw : 0.2
        const r = startLadder({
          course: ctx.course,
          iter,
          threshold,
          start_rung: bodyStr(body, 'start_rung') || bodyStr(body, 'rung_from') || 'c4l1',
          ckpt,
          requester: bodyStr(body, 'requester') || 'web',
        })
        if (r.deduped) {
          return okResp({ ok: true, message: '爬梯任务已在进行（去重，不重复启动）' })
        }
        return okResp({
          ok: true,
          message: `自动爬梯已启动 ${r.req_id}（it${iter}，阈值 ${threshold}）`,
        })
      }
      case 'evalLadderStop': {
        // R4 爬梯停止：只写 ladder_stop 请求；ticker 见 stop 即停（无状态推导）。
        const iterRaw = Number(body.iter)
        const iter = Number.isFinite(iterRaw) && iterRaw > 0 ? iterRaw : 0
        const r = stopLadder({
          course: ctx.course,
          iter,
          reason: bodyStr(body, 'reason') || undefined,
          requester: bodyStr(body, 'requester') || 'web',
        })
        return okResp({ ok: true, message: `爬梯已停止 ${r.req_id}` })
      }
      default:
        return null
    }
  } catch (e) {
    if (e instanceof ActionError) return errResp(e.message, 409)
    return errResp(e instanceof Error ? e.message : String(e), 500)
  }
}

// ================================================================
// curriculumLadderView —— I5（roadmap v2.0 §4-I5）：阶梯统一 identity 台账的
// 控制台 LAN 只读渲染。读 nn-training/ladder/LEDGER.jsonc（I4 gate runner 与
// biz/ladder_ledger.py 双写方，字段级 merge），返回 20 级 + 经典的 status /
// lastGate / hypothesis / teacherWR 摘要。与 God-AI evalboard 的 ladder.json
// （LadderRung）完全无关——命名特意区分。
// ================================================================
