/**
 * export-intent-rollout.ts — M8 意图 RL on-policy rollout collector（意图步 semi-MDP）。
 *
 * 与 export-rl-rollout.ts（per-tick move/fire）相对，本采集器按 **意图步** 记录：
 *   决策只在 replan tick（默认 replanEvery=30）发生；动作 = 采样的意图窗口动作；
 *   窗口内动作冻结（IntentExecutor / HierOptionExecutor 的 God-AI 子链共享委托）；
 *   奖励按窗口累计（intent-rl-reward.ts：击杀/清砖/拾取/阵亡/基地墙损 + potential
 *   shaping + 无产出切换成本 + 终局）。
 *
 * P′-4a：动作维由**权重的 `arch.intentDim`** 决定（单一来源）：
 *   8 = legacy intent 线（IntentExecutor，ESCAPE 死类掩码）；
 *   6 = option 联合槽线（HierOptionExecutor，HOLD_break 掩码，target 走执行器规则）。
 *   两种档位共用同一 shard 字段集（`inject` 宽 = actDim+1，`mask` 宽 = actDim）。
 *
 * 输出 shards（每局一个目录，npy + manifest；行宽 SSOT = 编码器常量
 * OBS_CHANNELS/BOARD/SCALAR_DIM，加/减通道只改编码器，禁止回字面量）：
 *   obs (N,C,H,W) u1 | scalars (N,S) f4 | inject (N,actDim+1) f4（prev one-hot + duration）
 *   a_intent (N,) u1 | lp_intent (N,) f4 | value (N,) f4 | reward (N,) f4
 *   done (N,) u1 | mask (N,actDim) u1（死类/非法槽掩码）| dt (N,) u2（窗口时长 tick，GAE 变步长 γ）
 * ——ppo_intent.py 消费（γ_step = γ_tick^Δt）。
 *
 * 确定性：采样 RNG = mulberry32(seed ^ 0x85ebca6b)（与 export-rl-rollout 同族，独立于
 * world.rng / godRng）；零 world.rng 消费；同 (stage,seed) 双跑逐字节一致。
 *
 * Usage:
 *   bun tools/sim/export-intent-rollout.ts --weights tmp/intent-rl/weights.json \
 *       --out tmp/intent-rl-traj/it1 --stages 0-3 --seeds 0-3 --max-ticks 12000
 *   # intent_target 实验（只对 6 维 option 权重）：
 *       ... --target-mode defense
 */
import { World } from '../../src/game/World'
import { Simulation } from '../../src/game/Simulation'
import { decodeStageGrid } from '../../src/nn/config-stage'
import { DIFFICULTIES } from '../../src/config/difficulty'
import { RULES, DEFAULT_RULES } from '../../src/config/rules'
import { STAGES } from '../../src/config/stages'
import { BASE_POS, START_LIVES } from '../../src/constants'
import { OBS_SCHEMA_MAJOR, OBS_CHANNELS, BOARD, SCALAR_DIM } from '../../src/nn/obs-encoder'
import { buildIntentModelFromText, type IntentModelLike } from '../../src/nn/infer'
import { IntentExecutor } from '../../src/nn/intent-executor'
import { HierOptionExecutor } from '../../src/nn/hier-option-executor'
import {
  OPTION_DIM,
  OPTION_SLOT_IDS,
  OPTION_SLOT_MASK,
  optionSlotShapingMult,
  type OptionTargetMode,
} from '../../src/ai/intent/options'
import { writeNpy } from '../../src/nn/npy'
import { writeFileSync, mkdirSync, readFileSync, existsSync } from 'node:fs'
import { RNG } from '../../src/utils/RNG'
import { buildPack, serviceElapsedSec } from './pack-container'
import {
  createGameTelemetry,
  gameMetricValues,
  observeGameEvents,
  observeGameTick,
  type GameTelemetry,
} from './rollout-telemetry'
import { runServe } from './serve-loop'
import { INTENT_IDS } from '../../src/ai/intent/vocab'
import {
  INTENT_REWARD,
  SWITCH_COST,
  potential,
  shapingStep,
  shapingMult,
  settleWindow,
} from '../../src/nn/intent-rl-reward'
import {
  scoreRun,
  V7_SCORE_CONFIG,
  type DimensionKey,
  type ScoreConfig,
  type Weights,
} from '../eval/godai-score'
import type { RunTelemetry } from './simulation-runner'

const MAX_TICKS = 36000
const DEFAULT_REPLAN = 30
const INTENT_DIM = INTENT_IDS.length // 8（legacy intent 档）

// 死类掩码：ESCAPE（idx 7）reflex-only，不参与采样/训练（与 IntentExecutor MASKED_INTENTS 一致）。
const INTENT_MASK = [1, 1, 1, 1, 1, 1, 1, 0] as const

// shard 文件名清单（--pack 打容器时按此顺序）。
export const INTENT_SHARD_FILES = [
  'obs.npy',
  'scalars.npy',
  'inject.npy',
  'a_intent.npy',
  'lp_intent.npy',
  'value.npy',
  'reward.npy',
  'done.npy',
  'mask.npy',
  'dt.npy',
] as const

// ---- 轻量可复现 PRNG（mulberry32）——采样 RNG，独立于 world.rng/godRng ----
function mulberry32(seed: number): () => number {
  let a = seed >>> 0
  return function () {
    a |= 0
    a = (a + 0x6d2b79f5) | 0
    let t = Math.imul(a ^ (a >>> 15), 1 | a)
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296
  }
}

/** 掩码 softmax 采样（ESCAPE 恒 -inf；返回 idx + logp）。导出供单测直测采样器。 */
export function sampleCat(
  logits: Float32Array,
  mask: readonly number[],
  rng: () => number,
): { idx: number; logp: number } {
  const n = logits.length
  let max = -Infinity
  for (let i = 0; i < n; i++) {
    const v = mask[i] !== 1 ? -1e9 : logits[i]
    if (v > max) max = v
  }
  const ps = new Float32Array(n)
  let sum = 0
  for (let i = 0; i < n; i++) {
    const v = mask[i] !== 1 ? -1e9 : logits[i]
    ps[i] = Math.exp(v - max)
    sum += ps[i]
  }
  for (let i = 0; i < n; i++) ps[i] /= sum
  const u = rng()
  let c = 0
  for (let i = 0; i < n; i++) {
    c += ps[i]
    if (u <= c) return { idx: i, logp: Math.log(ps[i] + 1e-8) }
  }
  return { idx: n - 1, logp: Math.log(ps[n - 1] + 1e-8) }
}

/** 基地保护环格（countBaseWall 口径）——环内清砖计入基地墙损、不计 BRICK_CLEAR。 */
function isBaseRingCell(col: number, row: number): boolean {
  const bc = BASE_POS.col
  const br = BASE_POS.row
  if (row === br - 1 && col >= bc - 1 && col <= bc + 2) return true
  if (row >= br && row <= br + 1 && (col === bc - 1 || col === bc + 2)) return true
  return false
}

export interface Step {
  obs: Uint8Array
  scalars: Float32Array
  inject: Float32Array
  a: number
  lp: number
  value: number
  reward: number
  done: number
  dt: number
}

interface ShardData {
  steps: Step[]
  n: number
}

function newShard(): ShardData {
  return { steps: [], n: 0 }
}

interface RunResult {
  shard: ShardData
  outcome: string
  ticks: number
  win: boolean
  kills: number
  intentCounts: number[]
  /** 动作维 = 权重的 `arch.intentDim`（8 = legacy intent；6 = P′-4a option 线）。 */
  actDim: number
  optionLine: boolean
  /** v7 godai-score 诊断（HTML 报告 score_mean/baseIntegrity/击杀数；reward 另用意图窗口）。 */
  score: number
  dims: Record<string, { value: number | null; raw: number }>
  /** 逐局 telemetry（manifest 逐局字段的唯一来源；不进 shard）。 */
  telemetry: GameTelemetry
  /** canonical 逐局指标快照（plan/intent-course-full-metrics §2.1）。 */
  metricValues: Record<string, number>
  enemyTotal: number
  startLives: number
}

// ---- v7 诊断打分配置（与 export-rl-rollout 同款守家优先 RL 败局带）----
// 意图 RL 的 reward 是意图窗口奖励（intent-rl-reward.ts），v7 dims 仅作 HTML 报告/
// 评估诊断（score_mean/baseIntegrity/击杀数），与训练奖励解耦。
const RL_LOSS_WEIGHTS: Weights = {
  progress: 0.3,
  baseIntegrity: 0.25,
  baseSafety: 0.25,
  tempo: 0.08,
  accuracy: 0.06,
  openingTempo: 0.03,
  loot: 0.03,
}
const RL_SCORE_CONFIG: ScoreConfig = { ...V7_SCORE_CONFIG, lossWeights: RL_LOSS_WEIGHTS }

export function runOne(
  stageIdx: number,
  stage: unknown,
  seed: number,
  difficulty: string,
  maxTicks: number,
  weightsText: string,
  replanEvery: number,
  customStage = false,
  targetMode: OptionTargetMode = 'nearest',
): RunResult {
  const world = new World()
  world.rng.reseed(seed)
  world.difficultyKey = difficulty
  world.difficulty = DIFFICULTIES[difficulty] ?? DIFFICULTIES['classic']
  world.rules = RULES[difficulty] ?? DEFAULT_RULES
  world.playerLevel = world.difficulty?.playerStartLevel ?? 0
  world.lives = world.difficulty?.startLives ?? START_LIVES

  const model: IntentModelLike = buildIntentModelFromText(weightsText)
  // P′-4a：动作维 = 权重 arch.intentDim 的单一来源（8 = legacy intent；6 = option 联合槽）。
  const actDim = model.intentDim
  const optionLine = actDim === OPTION_DIM
  if (!optionLine && actDim !== INTENT_DIM) {
    throw new Error(
      `export-intent-rollout: 权重 intentDim=${actDim}（只认 ${INTENT_DIM} intent / ${OPTION_DIM} option）`,
    )
  }
  // defense 是 option target 规则；8 维 intent 线没有锚点/IB 语义，必须响亮拒绝，
  // 不能让它静默按 nearest 跑出一条看似 defense 的轨迹。
  if (targetMode === 'defense' && !optionLine) {
    throw new Error(
      `export-intent-rollout: --target-mode defense 需要 ${OPTION_DIM} 维 option 权重` +
        `（当前 intentDim=${actDim}）`,
    )
  }
  const mask: readonly number[] = optionLine ? OPTION_SLOT_MASK : INTENT_MASK
  const shard = newShard()
  const rng = mulberry32((seed ^ 0x85ebca6b) >>> 0)
  const godRng = new RNG((seed ^ 0x9e3779b9) >>> 0)

  // 意图步半 MDP 记账状态（rlPick 闭包 + 主循环共享）。
  let pending: Step | null = null
  let windowStart = 0
  let windowReward = 0
  let windowShaping = 0 // potential shaping 单独累计（结算按意图 shapingMult 加权）
  let windowOutput = false // 本窗口是否有击杀/清砖/拾取（无产出切换成本判定）
  let prevIntent = -1

  const settle = (currentIntent: number, tick: number, terminal: boolean): void => {
    if (!pending) return
    const dt = tick - windowStart
    const switched = !terminal && currentIntent !== prevIntent
    // shaping 按本窗口动作加权（intent 8 类 / option 6 槽各自的表）：防守类窗口的
    // 守家梯度放大，反制 HUNT 单点坍缩；dense 分量不加权（语义无区分是坍缩根因，
    // 见 reward 注释）。
    pending.reward = settleWindow(
      windowReward +
        windowShaping * (optionLine ? optionSlotShapingMult(prevIntent) : shapingMult(prevIntent)),
      switched,
      windowOutput,
    )
    pending.done = terminal ? 1 : 0
    pending.dt = dt
    shard.steps.push(pending)
    shard.n++
    pending = null
  }

  const rlPick = (
    obs: Uint8Array,
    scalars: Float32Array,
    inject: Float32Array,
    tick: number,
  ): number => {
    model.intentForward(obs, scalars, inject)
    const { idx, logp } = sampleCat(model.intentLogits, mask, rng)
    // 结算上一窗口（切换判定用新采样意图）。
    settle(idx, tick, false)
    // 记录新意图步。
    pending = {
      obs: obs.slice(),
      scalars: scalars.slice(),
      inject: inject.slice(),
      a: idx,
      lp: logp,
      value: model.valueOut[0],
      reward: 0,
      done: 0,
      dt: 0,
    }
    windowStart = tick
    windowReward = 0
    windowShaping = 0
    windowOutput = false
    prevIntent = idx
    return idx
  }

  // P′-4a：option 线走 HierOptionExecutor（6 槽 + E2′ 注入），legacy 8 意图走 IntentExecutor。
  const executor = optionLine
    ? new HierOptionExecutor(world, { rng: godRng, rlPick, replanEvery, targetMode })
    : new IntentExecutor(world, { rng: godRng, rlPick, replanEvery, riskGated: false })
  const sim = new Simulation(world, executor as never)
  // 自定义关（classic35，id 2000+）与 export-rl-rollout 同口径：World.stageIndex 记 0。
  world.loadStageData(stage as never, customStage ? 0 : stageIdx)

  const intentCounts = Array.from({ length: actDim }, () => 0)
  // `kills` 是**事件口径**的玩家击杀（INTENT_REWARD.KILL 与 summary.totalKills 的历史口径）；
  // 指标列 `kills` 走 `world.killCount`（含 bomb 清屏），两者刻意不同源——与 per-tick
  // 导出器的分工一致，别在这里合并。
  let kills = 0
  let t = 0
  let outcome: string = 'timeout'

  // ---- 逐局 telemetry（scoreRun + 控制台画像；类口径唯一实现 = rollout-telemetry.ts）----
  const tel = createGameTelemetry(world, stage)

  while (t < maxTicks) {
    const phiBefore = potential(world)
    sim.tick()
    executor.endFrame() // 每 tick 重置 thought（InputLike 契约），否则 decide 只跑一次
    const phiAfter = potential(world)
    const shaping = shapingStep(phiBefore, phiAfter)
    windowShaping += shaping

    // 逐 tick 密集分量（窗口累计；击杀/清砖/拾取记产出）。
    // 事件数组喂两个读者：`observeGameEvents`（逐局 telemetry 唯一实现）与下方 reward
    // 分支（意图窗口奖励）。`consumeEvents()` 是一次性队列 ⇒ 先取一次再共享。
    const events = world.consumeEvents()
    const tally = observeGameEvents(tel, events, t)
    let dense = 0
    for (const e of events) {
      if (e.type === 'tank_destroyed') {
        if (e.by === 'player') {
          dense += INTENT_REWARD.KILL
          kills++
          windowOutput = true
        }
        if (e.tank.isPlayer) dense += INTENT_REWARD.LIFE_LOSS
      } else if (e.type === 'terrain_destroyed') {
        if (e.by === 'player' && !isBaseRingCell(e.col, e.row)) {
          dense += INTENT_REWARD.BRICK_CLEAR
          windowOutput = true
        }
      } else if (e.type === 'powerup_collected') {
        dense += INTENT_REWARD.PICKUP
        windowOutput = true
      }
    }
    // 基地环墙损失 / 到访格 / 基地压力 / 停滞 / 清场 tick：全走共享的逐 tick 收尾。
    // tick 传 `t + 1`：与 per-tick 导出器的「清场 tick = 已推进后的拍号」同口径。
    const wallsBefore = tel.baseWallIntact
    observeGameTick(tel, world, tally, { tick: t + 1, pressure: -phiAfter })
    if (tel.baseWallIntact < wallsBefore) {
      dense += (tel.baseWallIntact - wallsBefore) * INTENT_REWARD.BASE_WALL_LOSS
    }
    windowReward += dense

    t++
    if (world.state === 'stageclear' || world.state === 'victory' || world.state === 'gameover') {
      outcome =
        world.state === 'gameover'
          ? world.tileMap.isBaseDestroyed()
            ? 'base_destroyed'
            : 'lives_exhausted'
          : 'stage_clear'
      break
    }
  }

  // 终局结算：终局奖励入末窗 + 结算最后 pending（done=1，无切换）。
  const terminalReward =
    outcome === 'stage_clear'
      ? INTENT_REWARD.CLEAR_STAGE
      : outcome === 'base_destroyed'
        ? INTENT_REWARD.BASE_DESTROYED
        : outcome === 'lives_exhausted'
          ? INTENT_REWARD.LIVES_EXHAUSTED
          : INTENT_REWARD.TIMEOUT
  windowReward += terminalReward
  settle(prevIntent, t, true)

  // 意图动作分布（诊断；切换判定在结算时已入 reward）。
  for (const s of shard.steps) intentCounts[s.a]++

  // ---- v7 诊断打分（HTML 报告 score_mean/baseIntegrity/击杀数；与 reward 解耦）----
  const baseAlive = !world.tileMap.isBaseDestroyed()
  const baseWallIntact = tel.baseWallIntact
  const baseWallTotal = tel.baseWallTotal
  const scorable = {
    outcome,
    ticks: t,
    finalState: {
      killCount: kills,
      lives: world.lives,
      baseAlive,
    },
    firstKillTick: tel.firstKillTick,
    telemetry: {
      enemyTotal: tel.enemyTotal,
      startLives: tel.startLives,
      playerDeaths: tel.playerDeaths,
      playerShots: tel.playerShots,
      powerUpsSpawned: tel.powerUpsSpawned,
      powerUpsCollected: tel.powerUpsCollected,
      starsCollected: tel.starsCollected,
      finalPlayerLevel: world.playerLevel,
      baseWallIntact,
      baseWallTotal,
      basePressureMean:
        tel.basePressureSamples > 0 ? tel.basePressureSum / tel.basePressureSamples : 0,
      basePressureSamples: tel.basePressureSamples,
      cellsVisited: tel.cellsVisited.size,
      deaths: [],
    } satisfies Omit<RunTelemetry, 'deaths'> & { deaths: never[] },
  } as never
  const scored = scoreRun(scorable, RL_SCORE_CONFIG)
  const dims: Record<string, { value: number | null; raw: number }> = {}
  for (const k of Object.keys(scored.dims) as DimensionKey[]) {
    dims[k] = { value: scored.dims[k].value, raw: scored.dims[k].raw }
  }

  return {
    shard,
    outcome,
    ticks: t,
    win: outcome === 'stage_clear',
    kills,
    intentCounts,
    actDim,
    optionLine,
    score: scored.score,
    dims,
    telemetry: tel,
    metricValues: gameMetricValues(tel, world, t),
    enemyTotal: tel.enemyTotal,
    startLives: tel.startLives,
  }
}

export function writeIntentShard(
  dir: string,
  d: ShardData,
  manifest: unknown,
  actDim: number = INTENT_DIM,
): void {
  const N = d.n
  if (N === 0) return
  // 行宽 SSOT = 编码器常量（2026-09-14 x2-start it1 全灭回归同类）。
  const obs = new Uint8Array(N * OBS_CHANNELS * BOARD * BOARD)
  const scalars = new Float32Array(N * SCALAR_DIM)
  const injectDim = actDim + 1
  const inject = new Float32Array(N * injectDim)
  const a = new Uint8Array(N)
  const lp = new Float32Array(N)
  const value = new Float32Array(N)
  const reward = new Float32Array(N)
  const done = new Uint8Array(N)
  const mask = new Uint8Array(N * actDim)
  const dt = new Uint16Array(N)
  const maskRow = actDim === INTENT_DIM ? INTENT_MASK : OPTION_SLOT_MASK
  for (let i = 0; i < N; i++) {
    const s = d.steps[i]
    obs.set(s.obs, i * OBS_CHANNELS * BOARD * BOARD)
    scalars.set(s.scalars, i * SCALAR_DIM)
    inject.set(s.inject, i * injectDim)
    a[i] = s.a
    lp[i] = s.lp
    value[i] = s.value
    reward[i] = s.reward
    done[i] = s.done
    for (let j = 0; j < actDim; j++) mask[i * actDim + j] = maskRow[j]
    dt[i] = s.dt
  }
  writeNpy(`${dir}/obs.npy`, obs, [N, OBS_CHANNELS, BOARD, BOARD], 'u1')
  writeNpy(`${dir}/scalars.npy`, scalars, [N, SCALAR_DIM], 'f4')
  writeNpy(`${dir}/inject.npy`, inject, [N, injectDim], 'f4')
  writeNpy(`${dir}/a_intent.npy`, a, [N], 'u1')
  writeNpy(`${dir}/lp_intent.npy`, lp, [N], 'f4')
  writeNpy(`${dir}/value.npy`, value, [N], 'f4')
  writeNpy(`${dir}/reward.npy`, reward, [N], 'f4')
  writeNpy(`${dir}/done.npy`, done, [N], 'u1')
  writeNpy(`${dir}/mask.npy`, mask, [N, actDim], 'u1')
  writeNpy(`${dir}/dt.npy`, dt, [N], 'u2')
  writeFileSync(`${dir}/manifest.json`, JSON.stringify(manifest, null, 2))
}

function parseRange(s: string): number[] {
  const out: number[] = []
  for (const part of s.split(',')) {
    if (part.includes('-')) {
      const [a, b] = part.split('-').map((x) => parseInt(x, 10))
      for (let i = a; i <= b; i++) out.push(i)
    } else out.push(parseInt(part, 10))
  }
  return out
}

export function main(argv: string[] = process.argv.slice(2)): void {
  const t0 = Date.now()
  const args = argv
  let outDir = 'tmp/intent-rl-traj'
  let difficulty = 'hard'
  let stagesStr = '0-3'
  let seedsStr = '0-3'
  let maxTicks = MAX_TICKS
  let weightsPath = 'tmp/intent-rl/weights.json'
  let replan = DEFAULT_REPLAN
  let wver = ''
  let nodeLabel = ''
  let packPath = ''
  // M1d：课程自定义关（classic35，id 2000+）；意图线此前只跑内置关，P′-4a 起必须支持。
  let stageJson = ''
  let courseFp = ''
  let corpusFp = ''
  let targetMode: OptionTargetMode = 'nearest'
  for (let i = 0; i < args.length; i++) {
    if (args[i] === '--out') outDir = args[++i]
    else if (args[i] === '--difficulty') difficulty = args[++i]
    else if (args[i] === '--stages') stagesStr = args[++i]
    else if (args[i] === '--seeds') seedsStr = args[++i]
    else if (args[i] === '--max-ticks') maxTicks = parseInt(args[++i], 10)
    else if (args[i] === '--weights') weightsPath = args[++i]
    else if (args[i] === '--replan') replan = parseInt(args[++i], 10)
    else if (args[i] === '--wver') wver = args[++i]
    else if (args[i] === '--node-label') nodeLabel = args[++i]
    else if (args[i] === '--pack') packPath = args[++i]
    else if (args[i] === '--stage-json') stageJson = args[++i]
    else if (args[i] === '--course-fp') courseFp = args[++i]
    else if (args[i] === '--corpus-fp') corpusFp = args[++i]
    else if (args[i] === '--target-mode') {
      const v = args[++i]
      if (v !== 'nearest' && v !== 'defense') {
        console.error(`[export-intent-rollout] --target-mode 非法（${v}；只认 nearest|defense）`)
        process.exit(2)
      }
      targetMode = v
    }
  }
  const stages = parseRange(stagesStr)
  const seeds = parseRange(seedsStr)
  mkdirSync(outDir, { recursive: true })
  const weightsText = readFileSync(weightsPath, 'utf8')

  const outcomes: Record<string, number> = {}
  let totalSamples = 0
  let totalTicks = 0
  let wins = 0
  let totalKills = 0
  // 动作维由首个 run 的权重 arch.intentDim 决定（全部 run 共用同一 weights 文件）。
  let actDim = 0
  let optionLine = false
  const intentAcc: number[] = []
  const perGame: string[] = []
  /** 最近一局的单局 manifest（`--pack` 单局容器用：容器里必须是**逐局**画像，
   *  不是批次 summary —— 2026-11-29 intent 四列/行为面板全空的根因）。 */
  let lastManifest: Record<string, unknown> | null = null
  const scoreList: number[] = []
  const dimAcc: Record<string, number[]> = {}

  for (const si of stages) {
    const baseStage = STAGES[si]
    if (!stageJson && !baseStage) {
      perGame.push(`[SKIP] stage ${si}: not found`)
      continue
    }
    for (const seed of seeds) {
      // 守卫①（同 export-rl-rollout）：--stage-json 时先解码自定义关，短路 STAGES 解析。
      const stage = stageJson ? decodeStageGrid(stageJson, si, seed) : baseStage!
      const res = runOne(
        si,
        stage,
        seed,
        difficulty,
        maxTicks,
        weightsText,
        replan,
        !!stageJson,
        targetMode,
      )
      if (actDim === 0) {
        actDim = res.actDim
        optionLine = res.optionLine
        for (let j = 0; j < actDim; j++) intentAcc.push(0)
      } else if (res.actDim !== actDim) {
        throw new Error(`export-intent-rollout: 动作维混用 ${actDim} vs ${res.actDim}`)
      }
      outcomes[res.outcome] = (outcomes[res.outcome] ?? 0) + 1
      if (res.win) wins++
      totalKills += res.kills
      for (let j = 0; j < actDim; j++) intentAcc[j] += res.intentCounts[j]
      scoreList.push(res.score)
      for (const [k, v] of Object.entries(res.dims)) {
        if (v.value !== null) (dimAcc[k] ??= []).push(v.value)
      }
      const shardName = `rl_s${si}_seed${seed}`
      const manifest = {
        schemaMajor: OBS_SCHEMA_MAJOR,
        collector: 'INTENT-RL',
        policy: optionLine ? 'hier-option-rl' : 'intent-exec-rl',
        vocab: optionLine ? 'option6' : 'intent8',
        actionDim: actDim,
        rewardScheme: 'intent-window-v1',
        difficulty,
        stage: si,
        seed,
        outcome: res.outcome,
        ticks: res.ticks,
        nSamples: res.shard.n,
        replan,
        ...(targetMode === 'defense' ? { targetMode } : {}),
        kills: res.kills,
        intentCounts: res.intentCounts,
        switchCost: SWITCH_COST,
        // v7 诊断（HTML 报告 baseIntegrity 等读取）。
        score: res.score,
        dims: res.dims,
        // ---- 逐局画像（控制台四列/行为面板的数据源）----
        // 键名 = `rollout-telemetry` 的 canonical 列名；`compact_per_game` 只留
        // `_PER_GAME_FIELDS` 里的非空键，所以这里必须把**顶层同名列**一并写出来。
        // ⚠ 不写 `metrics_version`：intent shard 没有 metrics.npy，加了会被发布端的
        // 行宽门整轮剔掉（tests/remote/test_intent_core.py 守着）。
        playerDamageTaken: res.telemetry.playerDamageTaken,
        playerDeaths: res.telemetry.playerDeaths,
        powerUpsCollected: res.telemetry.powerUpsCollected,
        powerUpsSpawned: res.telemetry.powerUpsSpawned,
        puSpawnBomb: res.telemetry.puSpawnBomb,
        puSpawnTank: res.telemetry.puSpawnTank,
        puSpawnFreeze: res.telemetry.puSpawnFreeze,
        puSpawnShield: res.telemetry.puSpawnShield,
        puSpawnStar: res.telemetry.puSpawnStar,
        puGotBomb: res.telemetry.puGotBomb,
        puGotTank: res.telemetry.puGotTank,
        puGotFreeze: res.telemetry.puGotFreeze,
        puGotShield: res.telemetry.puGotShield,
        starsCollected: res.telemetry.starsCollected,
        stuckTicks: res.telemetry.stuckTicks,
        baseWallTotal: res.telemetry.baseWallTotal,
        baseWallIntact: res.telemetry.baseWallIntact,
        baseAlive: res.metricValues.baseAlive,
        enemyTotal: res.enemyTotal,
        startLives: res.startLives,
        playerLevel: res.metricValues.playerLevel,
        cellsVisited: res.metricValues.cellsVisited,
        firstKillTick: res.metricValues.firstKillTick,
        clearTick: res.metricValues.clearTick,
        metricValues: res.metricValues,
        // M1d / D14：自定义关标记与语料血缘（PPO 远端装载校验用；自定义关会话级）。
        ...(stageJson ? { customStages: '1' } : {}),
        ...(courseFp ? { course_fp: courseFp } : {}),
        ...(corpusFp ? { corpus_fp: corpusFp } : {}),
        ...(wver ? { wver, node: nodeLabel } : {}),
      }
      lastManifest = manifest
      if (res.shard.n > 0) writeIntentShard(`${outDir}/${shardName}`, res.shard, manifest, actDim)
      totalSamples += res.shard.n
      totalTicks += res.ticks
      perGame.push(
        `[OK] s${si} seed${seed} samples=${res.shard.n} outcome=${res.outcome} ticks=${res.ticks} win=${res.win} kills=${res.kills}`,
      )
    }
  }

  const total = seeds.length * stages.length
  const winRate = total > 0 ? wins / total : 0
  const stat = (xs: number[]): { mean: number; std: number; min: number; max: number } | null => {
    if (xs.length === 0) return null
    const mean = xs.reduce((a, b) => a + b, 0) / xs.length
    const std =
      xs.length > 1 ? Math.sqrt(xs.reduce((a, x) => a + (x - mean) ** 2, 0) / (xs.length - 1)) : 0
    return { mean, std, min: Math.min(...xs), max: Math.max(...xs) }
  }
  const dimMeans: Record<string, number> = {}
  for (const [k, xs] of Object.entries(dimAcc))
    dimMeans[k] = +(xs.reduce((a, b) => a + b, 0) / xs.length).toFixed(4)
  const summary = {
    collector: 'INTENT-RL',
    policy: optionLine ? 'hier-option-rl' : 'intent-exec-rl',
    vocab: optionLine ? 'option6' : 'intent8',
    actionDim: actDim,
    rewardScheme: 'intent-window-v1',
    difficulty,
    stages,
    seeds,
    games: total,
    winRate: +winRate.toFixed(4),
    outcomes,
    totalSamples,
    totalTicks,
    totalKills,
    intentCounts: intentAcc,
    replan,
    ...(targetMode === 'defense' ? { targetMode } : {}),
    switchCost: SWITCH_COST,
    // v7 诊断：scoreList/dimLists 供 run_rl_intent 聚合 score_mean/baseIntegrity 与
    // HTML 巡检「本段各关表现」读取。
    scoreStats: stat(scoreList),
    dimMeans,
    scoreList: scoreList.map((x) => +x.toFixed(5)),
    dimLists: Object.fromEntries(
      Object.entries(dimAcc).map(([k, xs]) => [k, xs.map((x) => +x.toFixed(5))]),
    ),
    ...(wver ? { wver, node: nodeLabel } : {}),
    // D14：pack 容器里的 manifest = 这份 summary（零落盘 shard 没有盘上 manifest），
    // 漏了血缘 ⇒ trainer 发布端把整轮 shard 判成异血缘、payload 为空、课程 abort。
    ...(courseFp ? { course_fp: courseFp } : {}),
    ...(corpusFp ? { corpus_fp: corpusFp } : {}),
  }
  console.log(perGame.join('\n'))
  console.log(`\n=== INTENT-RL on-policy rollout (intent-window-v1) ===`)
  console.log(`games=${total} winRate=${winRate.toFixed(4)} outcomes=${JSON.stringify(outcomes)}`)
  console.log(`totalSamples=${totalSamples} totalTicks=${totalTicks} totalKills=${totalKills}`)
  const actionIds: readonly string[] = optionLine ? OPTION_SLOT_IDS : INTENT_IDS
  console.log(`intentDist=${actionIds.map((id, i) => `${id}=${intentAcc[i] ?? 0}`).join(' ')}`)
  console.log(`shards under: ${outDir}  (consume with ppo_intent.py)`)
  writeFileSync(`${outDir}/_rl_report.json`, JSON.stringify(summary, null, 2))

  if (packPath) {
    if (stages.length !== 1 || seeds.length !== 1) {
      console.error('[export-intent-rollout] --pack requires exactly one stage and one seed')
      process.exit(2)
    }
    const shardDir = `${outDir}/rl_s${stages[0]}_seed${seeds[0]}`
    if (!existsSync(shardDir)) {
      console.error(
        `[export-intent-rollout] --pack: no shards written for s${stages[0]}/seed${seeds[0]} ` +
          `(0 samples — check maxTicks/stage validity)`,
      )
      process.exit(3)
    }
    const entries = INTENT_SHARD_FILES.map((name) => ({
      name,
      data: readFileSync(`${shardDir}/${name}`),
    }))
    // 容器 manifest = 批次 summary ∪ **单局** manifest（逐局画像优先）：
    // `combine_reports` 仍能直通（`games`=1 + `outcomes` + `totalSamples` 由 summary 提供，
    // `tests/remote/test_intent_core.py` 的 D14/聚合契约不变），而
    // `payload_pack._manifests` → `compact_per_game` 拿到 kills/ticks/telemetry/metricValues。
    const packManifest = {
      ...summary,
      ...lastManifest,
      stage: stages[0],
      seed: seeds[0],
      mode: 'rollout',
      elapsedSec: serviceElapsedSec(t0, argv),
    }
    writeFileSync(packPath, buildPack(packManifest, entries))
  }
}

if (import.meta.main) {
  if (process.argv.includes('--serve')) runServe(main)
  else main(process.argv.slice(2))
}
