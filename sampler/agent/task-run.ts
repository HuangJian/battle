/**
 * 任务执行（W3-8）：argv 拼装 + 一次性 spawn + 长驻池回退 + 结果出口/计数。
 *
 * 从 `sampler-agent.ts` 原样搬出，只把模块单例换成注入的 `TaskRunnerDeps`：
 * runtime（局序号/缓存/计数）、tasks（在飞/失败/产出窗口）、weights（两层权重）、
 * persist（长驻池）、runner（node/bun 引擎）。入口不再知道任何导出器参数。
 *
 * `runGame` 保留为单函数（>120 行是计划允许的例外）：它是一局任务的完整事务，
 * 拆开会把「argv 顺序 = 跨端契约」与 spawn/回退分支的原子性拆散，评审成本更高。
 */
import { spawn, type ChildProcess } from 'node:child_process'
import fs from 'node:fs'
import path from 'node:path'
import { DEFAULT_DECISION_K } from '../../src/nn/decision-gate'
import type { Admission } from '../admission-queue'
import { REPO_ROOT } from '../codehash-files'
import { OUTPUT_LINE_EVERY_MS, formatOutputLine } from '../output-window'
import { persistModeFor, type PersistAttempt } from '../persist-pool'
import type { LaunchPlan, RolloutRunner } from '../rollout-runner'
import { WORK_DIR } from './paths'
import type { PersistRuntime, PoolWorker } from './persist-runtime'
import { serveResult } from './result-cache'
import type { AgentRuntime } from './runtime'
import {
  cancelTaskState,
  currentOutputWindow,
  newInflightTask,
  noteTaskOutput,
  type CancelVerdict,
  type TaskRunState,
} from './task-state'
import type { OptionLayer, TaskRequest } from './task-request'
import type { WeightStore } from './weights'

export interface TaskRunOptions {
  signal?: AbortSignal
  startedAtMs?: number
}

/**
 * 选择一次性 spawn 的入口（§6.3）：dev 快照只有 TS 源码，node 预打包产物始终
 * 来自 REPO_ROOT。任务 cwd 已切到快照，若还走 node 打包产物就会「报新 codeHash、
 * 跑旧代码」——因此自定义根强制 bun 臂；repo 根保持既有引擎选择。
 */
export function launchPlanFor(
  runner: Pick<RolloutRunner, 'launch'>,
  entryTs: string,
  args: string[],
  activeRoot: string,
  repoRoot: string,
): LaunchPlan {
  if (path.resolve(activeRoot) !== path.resolve(repoRoot))
    return { cmd: process.execPath, argv: args, engine: 'bun' }
  return runner.launch(entryTs, args)
}

/** 任务执行的全部依赖（入口单点构造；测试可注入假 runtime/persist）。 */
export interface TaskRunnerDeps {
  runtime: AgentRuntime
  tasks: TaskRunState
  weights: WeightStore
  persist: PersistRuntime
  persistEnabled: boolean
  runner: () => RolloutRunner
  /** 只暴露任务结束要归还的槽位；准入排队仍住入口/路由。 */
  admission: Pick<Admission, 'release'>
  log: (line: string) => void
  logErr: (line: string) => void
  /** 测试注入临时目录；生产缺省 `WORK_DIR`。 */
  workDir?: string
  /** 测试注入仓库根；生产缺省 `REPO_ROOT`。 */
  repoRoot?: string
  /** 当前 activeCode 根（dev 快照）；缺省用 repoRoot。 */
  codeRoot?: () => string
}

/** 工厂补完默认值后的内部依赖（runGame 不再处理 undefined）。 */
type ResolvedTaskRunnerDeps = TaskRunnerDeps & {
  workDir: string
  repoRoot: string
  codeRoot: () => string
}

export interface TaskRunner {
  runGame(req: TaskRequest, opts?: TaskRunOptions): Promise<Buffer>
  beginTask(key: string, req: TaskRequest): void
  recordSuccess(key: string, req: TaskRequest, buf: Buffer): Buffer
  recordFailure(key: string, req: TaskRequest, e: unknown, opts: { storeForPoll: boolean }): string
  cancelTask(key: string): CancelVerdict
  startOutputTicker(say?: (line: string) => void): void
}

/** 子进程失败摘要（2026-09-14 mac 节点 BC 语料事故）。
 *
 *  bun/node 的崩溃输出以**源码帧**开头（`111 |   const masks = new Uint8Array(...)`），
 *  真正的 `TypeError: ...` 行在其后，栈顶帧再后。回传给训练机的 reason 只保留 tail 的
 *  **前** 300 字符（见 failedTasks）⇒ 恰好只剩源码片段：17 局失败在训练机侧只表现为
 *  无错误类型的乱码。本函数优先提取「源码帧 + 错误类型行 + 栈顶帧」，都取不到才退回尾部。 */
export function summarizeChildFailure(output: string): string {
  const lines = output.split('\n')
  const errIdx = lines.findIndex(
    (l) => /^\s*(?:error: )?(?:\w*Error|Error)\b/.test(l) || /^\s*error:/.test(l),
  )
  if (errIdx >= 0) {
    const errLine = lines[errIdx].trim()
    const frame = lines
      .slice(errIdx + 1)
      .find((l) => /^\s+at /.test(l))
      ?.trim()
    // 错误行上方的源码帧（bun 打印 "行号 | 源码"）——保留可定位到具体行
    const where = lines
      .slice(Math.max(0, errIdx - 4), errIdx)
      .reverse()
      .find((l) => /^\s*\d+ \|/.test(l))
      ?.trim()
    return [errLine, frame, where].filter(Boolean).join(' | ')
  }
  return output.trim().slice(-500)
}

function killChildTree(child: ChildProcess): void {
  if (child.exitCode !== null || child.killed) return
  if (process.platform === 'win32' && child.pid) {
    const tk = spawn('taskkill', ['/pid', String(child.pid), '/T', '/F'], {
      windowsHide: true,
      stdio: 'ignore',
    })
    tk.on('error', () => {})
    return
  }
  try {
    child.kill('SIGTERM')
  } catch {
    /* gone */
  }
  const t = setTimeout(() => {
    try {
      child.kill('SIGKILL')
    } catch {
      /* gone */
    }
  }, 2_000)
  t.unref?.()
}

/** D14 语料血缘参数：goal exporter 不认 `--course-fp`，其余（per-tick/intent/BC）都写。 */
export function courseFpArgs(courseFp: string, isGoalRollout: boolean): string[] {
  return courseFp && !isGoalRollout ? ['--course-fp', courseFp] : []
}

export type { OptionLayer }

/**
 * option-low 导出器的专属 argv（纯函数，单测直接对拍）。
 *
 * 这些参数必须与本机腿 `nn-training/worker/cmd.py::_option_low_cmd` 同形——
 * `--target-mode`/`--replan` 漏拼不会报错，只会让节点静默跑 nearest/默认 cadence。
 */
export function optionLowRolloutArgs(input: {
  optionWeights: string
  optionWver: string
  replan: number
  targetMode: string
}): string[] {
  const out = ['--option-weights', input.optionWeights]
  if (input.optionWver) out.push('--option-wver', input.optionWver)
  if (input.replan > 0) out.push('--replan', String(input.replan))
  // 2026-12-03 fail-closed：导出器要求显式值，nearest 也拼（节点不许落进缺省）。
  out.push('--target-mode', input.targetMode || 'nearest')
  return out
}

/**
 * option-low G3 节点腿的专属 argv（纯函数，单测直接对拍）。
 *
 * 两臂实现已把 targetMode 硬编码为 defense，故这里**不传** --target-mode；
 * 漏传/多传都会让节点与本机腿跑成不同口径。
 * 完整的节点命令 = 本函数 + `--out` + `sampleTailArgs(...)`（见 `optionLowGateFullArgs`）。
 */
export function optionLowGateArgs(input: {
  stage: number
  seed: number
  lowWeights: string
  optionWeights: string
  optionWver: string
  /**
   * 混合系数 α（2026-12-02）：缺省 0.5 = 历史口径。
   *
   * 加它的理由：α 扫描（零训练判决面）要在集群上跑多个 α，而旧 argv 把它写死成
   * `'0.5'` ⇒ 节点只能跑一档。新增参数是**纯增量**：不传 = 逐字节旧命令。
   * 旧 agent 不认识 `optionAlpha` 查询参数会发生什么见能力位
   * `optionLowAlphaSupport`——trainer 侧对 α≠0.5 一律 fail-closed 拒派，
   * 因为旧 agent 会静默按 0.5 跑，混批比不派更坏。
   */
  alpha?: number
  stageJson?: string
  livesOverride?: string
  playerLevel?: string
}): string[] {
  const out = [
    '--stage',
    String(input.stage),
    '--seed',
    String(input.seed),
    '--low-weights',
    input.lowWeights,
    '--option-weights',
    input.optionWeights,
    '--option-wver',
    input.optionWver,
    '--alpha',
    String(input.alpha ?? 0.5),
  ]
  if (input.stageJson) out.push('--stage-json', input.stageJson)
  if (input.livesOverride) out.push('--lives-override', input.livesOverride)
  if (input.playerLevel) out.push('--player-level', input.playerLevel)
  return out
}

/**
 * 所有「单导出器 + 权重」任务的公共尾（纯函数，单测对拍）。
 *
 * `--pack` 是回传契约本身：漏它 ⇒ agent 报 `produced no result pack`、节点白跑。
 * `--pack-memory` 只在 replay 档的 option-low rollout 用（full/eval/gate 从盘读）。
 */
export function sampleTailArgs(input: {
  maxTicks: number
  difficulty: string
  wver: string
  nodeLabel: string
  packFile: string
  packMemory: boolean
}): string[] {
  const out = [
    '--max-ticks',
    String(input.maxTicks),
    '--difficulty',
    input.difficulty,
    '--wver',
    input.wver,
    '--node-label',
    input.nodeLabel,
    '--pack',
    input.packFile,
  ]
  if (input.packMemory) out.push('--pack-memory')
  return out
}

/**
 * eval-gate 的**完整**节点 argv（专属段 + `--out` + 公共尾）。
 *
 * 这个函数存在的理由（2026-12-01 评审）：只测 `optionLowGateArgs` 时，
 * 公共尾（`--pack/--wver/--max-ticks/--difficulty/--node-label`）漏在 `else` 分支里
 * 没被拼上也测不出来 —— 节点会 100% `--wver required` 退出，gate 永远静默回退本机。
 */
export function optionLowGateFullArgs(input: {
  stage: number
  seed: number
  maxTicks: number
  difficulty: string
  wver: string
  lowWeights: string
  optionWeights: string
  optionWver: string
  alpha?: number
  stageJson?: string
  livesOverride?: string
  playerLevel?: string
  nodeLabel: string
  outDir: string
  packFile: string
}): string[] {
  return [
    ...optionLowGateArgs(input),
    '--out',
    input.outDir,
    ...sampleTailArgs({
      maxTicks: input.maxTicks,
      difficulty: input.difficulty,
      wver: input.wver,
      nodeLabel: input.nodeLabel,
      packFile: input.packFile,
      packMemory: false,
    }),
  ]
}

async function runGame(
  deps: ResolvedTaskRunnerDeps,
  req: TaskRequest,
  opts: TaskRunOptions = {},
): Promise<Buffer> {
  const {
    stage,
    seed,
    maxTicks,
    difficulty,
    mode,
    kind,
    policy,
    heartbeat,
    goalCoarse,
    dodge,
    wver,
    stageJson,
    livesOverride,
    playerLevel,
    courseFp,
    wins,
    nearMiss,
    course,
    decisionEvents,
    decisionK,
    skipSteelOnlyShots,
    breakBricksOnPath,
    suppressUselessFire,
    suppressLeadMissFire,
    openingConnect,
    labelMode,
    corpusFmt,
    targetMode,
    optionLayer,
    optionAlpha,
  } = req
  // eval 用 replanTicks（--replan-ticks），rollout 用 replan；mode 互斥 ⇒ 合并成一个槽。
  const replan = mode === 'eval' ? req.replanTicks || req.replan : req.replan
  const signal = opts.signal
  const serviceStartedAtMs = opts.startedAtMs ?? 0
  if (signal?.aborted) throw new Error('task cancelled')
  // 多桶：按 (course, kind, wver) 精确取——同节点可同时服务多个课程/权重的训练流。
  // mode=bc（BC 语料任务，2026-09-13）：God-AI 教师自对弈，无策略权重语义——
  // 跳过权重桶查找（调用方 /v1/task 已保证只有 bcSupport 节点会收到该模式）。
  // mode=bc-v6（2026-11-05）：走 export-rl-rollout，需要 label_policy 权重（wver=sha）。
  const isBcLegacy = mode === 'bc'
  const isBcV6 = mode === 'bc-v6'
  const ws = isBcLegacy ? null : deps.weights.get(kind, wver, course)
  if (!ws && !isBcLegacy)
    throw new Error(`no weights cached for kind=${kind} wver=${wver.slice(0, 12)}…`)
  const wfile = ws?.file ?? ''
  // 干净评估走独立贪心 runner（不在 codeHash 集内，见 export-eval-game.ts 头注释）；
  // 只产 _eval_report.json，无 npy shards。v3.7：mode=eval 支持 policy=intent-exec
  // （意图网络选意图 + God-AI 白名单子链），意图权重经 kind='intent' 单独缓存。
  // M8（v3.10）：kind='intent' 且 mode='rollout' → export-intent-rollout.ts（意图步
  // semi-MDP 采样，reward/dt/mask/inject 全变）——意图 RL 分布式 rollout。
  // BC（2026-09-13）：mode='bc' → export-godai-bc.ts（God-AI 单局 → BCV2 npy shard）。
  const isEval = mode === 'eval'
  // P′-4c 集群 gate（2026-12-01）：同一对两臂、单任务；也必须解析第二层权重。
  const isEvalGate = mode === 'eval-gate'
  const isIntentRollout = kind === 'intent' && !isEval
  // P′-4c 集群 rollout：两层权重 + 独立导出器（单层导出器会静默丢 --option-weights）。
  const isOptionLow = kind === 'option-low' && !isEval
  const needsOptionLayer = isOptionLow || isEvalGate
  if (needsOptionLayer && !optionLayer?.wver) {
    throw new Error('option-low task missing optionWver (两层权重缺上层策略 sha)')
  }
  const optionWs = needsOptionLayer
    ? deps.weights.get(optionLayer!.kind || 'option', optionLayer!.wver, course)
    : null
  if (needsOptionLayer && !optionWs) {
    throw new Error(
      `no weights cached for kind=${optionLayer!.kind || 'option'} ` +
        `wver=${optionLayer!.wver.slice(0, 12)}…（上层冻结 option 策略）`,
    )
  }
  // T7.2：kind='goal' 且 mode='rollout' → export-goal-rollout.ts（goal 承诺步采样）。
  // 心跳承诺期经 URL 参数 heartbeat 透传（缺省 240）；--coarse 由 URL 参数 goalCoarse=1。
  const isGoalRollout = kind === 'goal' && !isEval
  const seq = ++deps.runtime.gameSeq
  const gameDir = path.join(deps.workDir, `game-${process.pid}-${seq}`)
  // 单线程事件循环服务里不做同步 FS：慢盘 / 挂载点抖动会卡住所有在飞请求
  // （docs/nn/runtime-opt.md 记过挂载点挂住导致整轮拒收）。
  await fs.promises.mkdir(gameDir, { recursive: true })
  try {
    // §353：exporter 入口先取出，交给 runner 决定用 bun 直跑 TS 还是 node 跑打包产物。
    const entryTs = isEvalGate
      ? 'tools/sim/export-option-low-gate.ts'
      : isEval
        ? 'tools/sim/export-eval-game.ts'
        : isBcLegacy
          ? 'tools/sim/export-godai-bc.ts'
          : isGoalRollout
            ? 'tools/sim/export-goal-rollout.ts'
            : isIntentRollout
              ? 'tools/sim/export-intent-rollout.ts'
              : isOptionLow
                ? 'tools/sim/export-option-low-rollout.ts'
                : 'tools/sim/export-rl-rollout.ts'
    const packFile = path.join(gameDir, '_result.pack')
    const scriptName = isEvalGate
      ? 'export-option-low-gate'
      : isEval
        ? 'export-eval-game'
        : isBcLegacy
          ? 'export-godai-bc'
          : isGoalRollout
            ? 'export-goal-rollout'
            : isIntentRollout
              ? 'export-intent-rollout'
              : isOptionLow
                ? 'export-option-low-rollout'
                : 'export-rl-rollout'
    const runner = deps.runner()
    const activeRoot = deps.codeRoot()
    const launchEngine =
      path.resolve(activeRoot) === path.resolve(deps.repoRoot) ? runner.engine : 'bun'
    const nodeLabel = `${launchEngine}-${process.pid}`
    let args: string[]
    if (isEvalGate) {
      args = [
        entryTs,
        ...optionLowGateFullArgs({
          stage,
          seed,
          maxTicks,
          difficulty,
          wver: ws!.sha,
          lowWeights: wfile,
          optionWeights: optionWs!.file,
          optionWver: optionLayer!.wver,
          alpha: optionAlpha,
          stageJson,
          livesOverride,
          playerLevel,
          nodeLabel,
          outDir: gameDir,
          packFile,
        }),
      ]
    } else if (isBcLegacy) {
      // BC 任务参数（export-godai-bc.ts）：单局 stage/seed + 教师口径，无权重。
      args = [entryTs, '--stage', String(stage), '--seed', String(seed)]
      if (stageJson) args.push('--stage-json', stageJson)
      if (livesOverride) args.push('--lives-override', livesOverride)
      if (playerLevel) args.push('--player-level', playerLevel)
      args.push(
        '--difficulty',
        difficulty,
        '--max-ticks',
        String(maxTicks),
        '--wins',
        wins,
        '--near-miss-times',
        nearMiss,
        '--node-label',
        nodeLabel,
        '--pack',
        packFile,
        '--pack-memory',
      )
    } else {
      args = [entryTs, '--weights', wfile, '--out', gameDir]
      if (isEval) {
        // export-eval-game.ts 用单数形式 --stage/--seed
        args.push('--stage', String(stage), '--seed', String(seed))
        if (policy && policy !== 'nn') {
          args.push('--policy', policy)
          const iw = deps.weights.latest('intent')
          if (policy === 'intent-exec' && iw) args.push('--intent-weights', iw.file)
          // P′-4a option 线：一次性评估把权重按 kind='eval' 上传，直接复用本任务
          // 已缓存的 wfile（deps.weights.latest('intent') 在这条通道上可能是旧权重）。
          if (policy === 'hier-option') args.push('--intent-weights', wfile)
          // intent target 规则（2026-12-03 fail-closed）：hier-option 必须显式拼，
          // 缺省也拼 nearest —— agent 在这里把「没给」变成明确选择（否则节点静默跑缺省）。
          if (policy === 'hier-option') args.push('--target-mode', targetMode || 'nearest')
          // T8.5：goal 策略权重经 kind='goal' 桶缓存。
          const gw = deps.weights.latest('goal')
          if (policy === 'goal' && gw) args.push('--goal-weights', gw.file)
        }
        // M1d 双侧同规：eval 也支持课程自定义关 stageJson + lives/level 覆盖
        if (stageJson) args.push('--stage-json', stageJson)
        if (livesOverride) args.push('--lives-override', livesOverride)
        if (playerLevel) args.push('--player-level', playerLevel)
        // R2 事件 rung：本局走事件门（缺席/false = 老行为；BC 路径不进，语料保持均匀 K 典范）。
        if (decisionEvents) args.push('--decision-events')
        // 决策周期 K（plan/k5-rhythm.plan.md）：仅非默认值透传（缺席 = 导出器缺省 10，
        // 旧训练侧/旧调用逐字节不变）；评估必须与训练同节奏。
        if (decisionK !== DEFAULT_DECISION_K) args.push('--decision-k', String(decisionK))
        // 评估/部署链推理规则：顶钢空枪门（训练 rollout 分支不拼此开关）。
        if (skipSteelOnlyShots) args.push('--skip-steel-only-shots')
        if (breakBricksOnPath) args.push('--break-bricks-on-path')
        if (suppressUselessFire) args.push('--suppress-useless-fire')
        if (suppressLeadMissFire) args.push('--suppress-lead-miss-fire')
        // Hybrid opening：评估局套 opening controller（默认条件接管）。
        if (openingConnect) args.push('--opening-connect')
        // option 承诺时长（2026-12-03）：只对 option 线有语义；`replan > 0` 才拼，
        // 缺省 = 执行器默认 30（旧命令逐字节不变）。漏拼 = 静默跑 30 ⇒ 整批
        // 「120 拍承诺」的读数作废，所以 trainer 侧有 evalReplanSupport 能力门。
        if (replan > 0 && policy === 'hier-option') args.push('--replan-ticks', String(replan))
      } else {
        args.push('--stages', String(stage), '--seeds', String(seed))
        // greedy 分层采集（plan/greedy-outcome-quota rev5）：**所有节点**都要能按 argmax
        // 采 rollout，不再只有 BC v6。`labelMode=greedy` 已进 taskKey（:lmg）⇒
        // 同 (iterId,stage,seed) 的 greedy 局不会命中采样局的 resultCache。
        if (labelMode === 'greedy' || (isBcV6 && labelMode === 'argmax'))
          args.push('--teacher-argmax')
        // R2 事件 rung：本局走事件门（缺席/false = 老行为）。
        if (decisionEvents) args.push('--decision-events')
        // 决策周期 K：仅非默认值透传（缺席 = 导出器缺省 10，旧训练侧逐字节不变）。
        if (decisionK !== DEFAULT_DECISION_K) args.push('--decision-k', String(decisionK))
        // Hybrid opening：rollout 也套同一个 controller（policy_mask 由导出器落）。
        if (openingConnect) args.push('--opening-connect')
        // P2：replay 语料。2026-11-30 起 intent 也接入（plan/intent-replay-corpus.plan.md
        // D3/D4：`export-intent-rollout.ts` 认 `--corpus-fmt`、`intentShardFiles()` 按形态
        // 出清单）。goal 线尚未接入，仍由 /v1/task 400 拦下。
        if (corpusFmt === 'replay' && !isGoalRollout) args.push('--corpus-fmt', 'replay')
        // M1d：课程自定义关 stageJson + 命数/星级覆盖（plan §5.2，导出器端四守卫）。
        if (stageJson) args.push('--stage-json', stageJson)
        if (livesOverride) args.push('--lives-override', livesOverride)
        if (playerLevel) args.push('--player-level', playerLevel)
        if (isBcV6) {
          // v6 BC：权重已由 /v1/task 按 label_policy sha 缓存；argmax=教师标签，
          // sampled=策略采样标签。course_fp 进 export-rl-rollout 的 shard manifest。
          // `--teacher-argmax` 已在上方按 labelMode 统一拼，这里不再重复。
          args.push(...courseFpArgs(courseFp, false))
        } else {
          if (isIntentRollout && replan > 0) args.push('--replan', String(replan))
          // 2026-12-03 fail-closed：导出器要求显式值，nearest 也拼（旧缺省路径曾静默混语料）。
          if (isIntentRollout) args.push('--target-mode', targetMode || 'nearest')
          if (isGoalRollout) {
            args.push('--heartbeat', String(heartbeat))
            if (goalCoarse) args.push('--coarse')
          }
          // goal-nn 卡 A3：dodge 模式覆盖（''=不传，导出器按 stage 解析默认）。
          if (dodge) args.push('--dodge', dodge)
          // P′-4c：第二层权重 + 与 intent 同规的 target/replan（漏拼会静默跑
          // nearest / 默认 replan，本机与节点产出不同语料）。
          if (isOptionLow) {
            args.push(
              ...optionLowRolloutArgs({
                optionWeights: optionWs!.file,
                optionWver: optionLayer!.wver,
                replan,
                targetMode,
              }),
            )
          }
          // D14：语料血缘 course_fp 进 shard manifest（intent exporter 也认该参数；
          // 漏传 ⇒ 发布端 D14 全剔 ⇒ 空 payload abort）。
          args.push(...courseFpArgs(courseFp, isGoalRollout))
        }
      }
      args.push(
        ...sampleTailArgs({
          maxTicks,
          difficulty,
          wver: ws!.sha,
          nodeLabel,
          packFile,
          // option-low 内存路径只在 replay 档启用（实测 1200 tick、8 并发 ≈ 110MB/进程）；
          // full 档 obs 每 tick 51KB，仍从盘读，避免 8 槽把节点内存顶穿。
          packMemory: !(isOptionLow && corpusFmt !== 'replay'),
        }),
      )
    }
    // 服务时长由导出器在子进程内一次写进容器 manifest：agent 侧不再为了改这一个
    // 字段把整个 BCV2 容器 gunzip + 重压（真实容器 3.1–12.6 MB frame，实测
    // 13–44 ms/局同步阻塞主线程）。缺席该参数时导出器回退自己的 t0，旧口径不变。
    if (serviceStartedAtMs > 0) args.push('--service-started-at-ms', String(serviceStartedAtMs))
    const plan = launchPlanFor(runner, entryTs, args, activeRoot, deps.repoRoot)
    let packBuf: Buffer | null = null
    // §368：--persist 时 per-tick rollout 走长驻 worker（省每局进程启动/JIT 预热/wasm 编译），
    // 失败自动回退一次性 spawn（本局不丢）。
    let attempt: PersistAttempt = 'skipped'
    /** worker 报了「这一局错」时留下的那个**健康**worker：只有「一次性却跑通」才把它换掉。 */
    let errWorker: PoolWorker | null = null
    // 进池的准入 = 这个导出器在同质入口的 mode 表里（BC / 未知条目 ⇒ 一次性 spawn）。
    const persistMode = deps.persistEnabled ? persistModeFor(entryTs) : null
    if (persistMode) {
      const run = await deps.persist.run(persistMode, args, gameDir, signal)
      attempt = run.outcome
      errWorker = run.worker
      if (signal?.aborted) throw new Error('task cancelled')
    }
    if (attempt === 'ok') {
      deps.persist.note('ok')
      runner.noteSuccess(plan.engine)
      packBuf = await fs.promises.readFile(packFile)
    } else if (attempt === 'busy') {
      // 背压显式入账（状态不变）：旧实现把「池满」也算失败，3 连就把池永久关掉。
      deps.persist.note('busy')
    }
    if (!packBuf) {
      // ---- 一次性 spawn（默认路径 / 长驻不可用或失败时的兜底）----
      const child = spawn(plan.cmd, plan.argv, {
        cwd: deps.codeRoot(),
        stdio: ['ignore', 'pipe', 'pipe'],
        // Windows：隐藏子进程控制台窗口（否则 self 节点每个对局都会弹黑窗抢焦点）。
        windowsHide: true,
      })
      const onAbort = (): void => killChildTree(child)
      if (signal?.aborted) onAbort()
      else signal?.addEventListener('abort', onAbort, { once: true })
      let tail = ''
      const cap = (chunk: Buffer): void => {
        tail = (tail + chunk.toString('utf8')).slice(-4000)
      }
      child.stdout.on('data', cap)
      child.stderr.on('data', cap)
      const rc = await new Promise<number>((resolve, reject) => {
        child.on('error', reject)
        child.on('close', (code) => resolve(code ?? -1))
      })
      signal?.removeEventListener('abort', onAbort)
      if (signal?.aborted) throw new Error('task cancelled')

      if (rc !== 0) {
        // 引擎级降级判定：node 连续 NODE_FAIL_LIMIT 次失败 → 该进程余生回退 bun。
        runner.noteFailure(plan.engine, `rc=${rc} ${tail.slice(-200)}`)
        // 两路都挂 ⇒ 任务/数据问题：池无责——**worker 也留着**（以前这里已经把它杀了，
        // 于是一条缺参数的请求会让节点白付一次冷启：a95 实测 7–8s/条 vs 热池 1.4s/条）。
        // 显式记一笔 taskErr（状态不变）只是让「为什么没动池的账」在代码里读得出来。
        if (attempt === 'taskErr') deps.persist.note('taskErr')
        throw new Error(`${scriptName} exited ${rc}: ${summarizeChildFailure(tail)}`)
      }

      runner.noteSuccess(plan.engine)
      if (attempt === 'failed') {
        // 池的账只在「worker 挂但**一次性跑通**」时记：一次性也挂 ⇒ 任务/数据问题（异常照旧上抛），
        // 不动池。2026-09-28 a95 现场：一条缺 --lives-override 的 rollout 请求 3 连把池熔断了。
        deps.persist.notePoolFailure()
      } else if (attempt === 'taskErr') {
        // worker 说这一局错、而一次性同 argv 却跑通 ⇒ **两路结论不一致**：这不是任务问题，
        // 是池这一路可疑（serve 与一次性在 argv / 环境上起了分歧——那正是池的收益会被静默
        // 抵消的形态）。照池的失败记，并把那个 worker 换掉。
        deps.persist.recycle(errWorker)
        deps.persist.notePoolFailure()
      }
      // 子进程已把结果打成 BCV2 容器（manifest 含 stage/seed/mode/elapsedSec 溯源戳），
      // 主线程只做一次异步顺序读——不再读 12 个 shard + base64 + gzip。
      // 直接 read + catch，而非 existsSync 再 read（TOCTOU + 两次系统调用）。
      try {
        packBuf = await fs.promises.readFile(packFile)
      } catch {
        throw new Error(`${scriptName} produced no result pack: ${tail}`)
      }
    }
    return packBuf
  } finally {
    // 清理失败不得盖掉任务本身的结果/异常。
    await fs.promises.rm(gameDir, { recursive: true, force: true }).catch(() => {})
  }
}

/** 一局任务的依赖注入单点（入口只构造一次）。 */
export function createTaskRunner(deps: TaskRunnerDeps): TaskRunner {
  const withDefaults: ResolvedTaskRunnerDeps = {
    ...deps,
    workDir: deps.workDir ?? WORK_DIR,
    repoRoot: deps.repoRoot ?? REPO_ROOT,
    codeRoot: deps.codeRoot ?? (() => deps.repoRoot ?? REPO_ROOT),
  }
  return {
    runGame: (req, opts) => runGame(withDefaults, req, opts),
    beginTask: (key, req) => beginTask(withDefaults, key, req),
    recordSuccess: (key, req, buf) => recordSuccess(withDefaults, key, req, buf),
    recordFailure: (key, req, e, opts) => recordFailure(withDefaults, key, req, e, opts),
    cancelTask: (key) => cancelTask(withDefaults, key),
    startOutputTicker: (say) =>
      startOutputTicker(withDefaults.tasks, withDefaults.runtime, say ?? withDefaults.log),
  }
}

/** 取消一个在飞任务（幂等）；返回 not-found 时 handler 回 404。 */
function cancelTask(deps: ResolvedTaskRunnerDeps, key: string): CancelVerdict {
  const verdict = cancelTaskState(deps.tasks.inflight.get(key))
  if (verdict === 'cancelled') {
    deps.runtime.cancelledTotal++
    deps.log(`[sampler-agent] task CANCELLED key=${key}`)
  }
  return verdict
}

/** 起「近 30 分钟产出」摘要节拍（每 10 分钟一行；用户 2026-10-18 指令）。 */
export function startOutputTicker(
  tasks: TaskRunState,
  runtime: AgentRuntime,
  say: (line: string) => void,
): void {
  const t = setInterval(() => {
    try {
      say(
        `[sampler-agent] 近30min产出 ${formatOutputLine(
          currentOutputWindow(tasks, runtime.startedAt),
          {
            inflight: tasks.inflight.size,
            total: runtime.gamesDoneTotal,
            failedRecent: tasks.failedTasks.size,
          },
        )}`,
      )
    } catch {
      /* best effort：摘要行坏了不影响服务 */
    }
  }, OUTPUT_LINE_EVERY_MS) as ReturnType<typeof setInterval> & { unref?: () => void }
  t.unref?.()
}

/**
 * 结果计数器/缓存出口的单点：同步流式与异步后台两条路径都走这里，
 * 防止缓存命中率、产出窗口与完成计数在两条路径上出现两套口径。
 */
function recordSuccess(
  deps: ResolvedTaskRunnerDeps,
  key: string,
  req: TaskRequest,
  buf: Buffer,
): Buffer {
  const served = serveResult(deps.runtime.cache, key, buf)
  deps.runtime.gamesDoneTotal++
  deps.tasks.gamesDoneByIter.set(req.iterId, (deps.tasks.gamesDoneByIter.get(req.iterId) ?? 0) + 1)
  noteTaskOutput(deps.tasks, req.mode, req.iterId, true)
  return served
}

/** 失败计数/产出窗口/最后错误单点；异步路径额外把错误留给 /v1/result 一次性消费。 */
function recordFailure(
  deps: ResolvedTaskRunnerDeps,
  key: string,
  req: TaskRequest,
  e: unknown,
  opts: { storeForPoll: boolean },
): string {
  const msg = e instanceof Error ? e.message : String(e)
  noteTaskOutput(deps.tasks, req.mode, req.iterId, false)
  if (opts.storeForPoll) deps.tasks.failedTasks.set(key, msg.slice(0, 600))
  deps.runtime.lastError = `${new Date().toISOString()} s${req.stage}/seed${req.seed}: ${msg}`
  return msg
}

function beginTask(deps: ResolvedTaskRunnerDeps, key: string, req: TaskRequest): void {
  const task = newInflightTask(req.stage, req.seed)
  deps.tasks.inflight.set(key, task)
  // 每局 beginTask/done/finally 不打日志：多 worker RL 采样下会刷爆 tmp/sampler-agent.log。
  // 进度看 /v1/status（gamesDoneTotal/inflight）；失败走 task FAILED。
  runGame(deps, req, { signal: task.signal, startedAtMs: task.startedAt })
    .then((buf) => {
      recordSuccess(deps, key, req, buf)
    })
    .catch((e: unknown) => {
      if (task.signal.aborted) return
      const msg = recordFailure(deps, key, req, e, { storeForPoll: true })
      deps.logErr(
        `[sampler-agent] task FAILED key=${key} stage=${req.stage} seed=${req.seed} ` +
          `msg=${msg} failedTasks.size=${deps.tasks.failedTasks.size}`,
      )
    })
    .finally(() => {
      deps.admission.release()
      deps.tasks.inflight.delete(key)
    })
}
