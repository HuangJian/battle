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
import {
  OBS_SCHEMA_MAJOR,
  OBS_CHANNELS,
  BOARD,
  SCALAR_DIM,
  ENTITY_SCHEMA_MAJOR,
  ENTITY_TOKENS,
  ENTITY_FEAT_DIM,
  ENTITY_FINGERPRINT,
} from '../../src/nn/obs-encoder'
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
import { InputRecorder } from '../../src/replay/InputRecorder'
import type { InputLike } from '../../src/game/Input'
import { serializeReplayFile } from '../../src/replay/file'
import { replayTypeFromOutcome } from '../../src/replay/types'
import { replayCodeSha, type ReplayArtifact } from './export-rl-rollout'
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

/** P′-5：entity 线**追加**的两个成员（缺席 = 旧 shard 逐字节不变）。 */
export const INTENT_ENTITY_SHARD_FILES = ['entities.npy', 'entity_mask.npy'] as const

/**
 * replay 语料（`--corpus-fmt replay`）的成员集：去掉 obs/scalars（worker 的
 * `replay_converter.js` 从 replay 重建），换成 replay 两成员。其余 8 个小字段照传——
 * 它们占整份 payload 的 2.3%（实测 6.3 MB / 281.6 MB），重建它们等于把执行器的决策
 * 再实现一遍，收益不成比例。
 *
 * 顺序 = `writeIntentShard` 的落盘顺序（小字段 → replay），与 per-tick 的
 * `replayShardFileNames` 同约定。
 */
export function intentShardFiles(corpusFmt: 'full' | 'replay', entity = false): readonly string[] {
  const base = entity
    ? [...INTENT_SHARD_FILES, ...INTENT_ENTITY_SHARD_FILES]
    : [...INTENT_SHARD_FILES]
  if (corpusFmt === 'full') return base
  const dropped = new Set(['obs.npy', 'scalars.npy'])
  return [...base.filter((n) => !dropped.has(n)), 'replay.json', 'replay_meta.json']
}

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
  /** P′-5：entity 线才有（非 entity 权重保持 undefined ⇒ 旧 shard 逐字节不变）。 */
  entities?: Float32Array
  entityMask?: Uint8Array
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
  /** P′-5：权重带 entity token 架构（arch.entityTokens=17）。 */
  hasEntity: boolean
  /** v7 godai-score 诊断（HTML 报告 score_mean/baseIntegrity/击杀数；reward 另用意图窗口）。 */
  score: number
  dims: Record<string, { value: number | null; raw: number }>
  /** 逐局 telemetry（manifest 逐局字段的唯一来源；不进 shard）。 */
  telemetry: GameTelemetry
  /** canonical 逐局指标快照（plan/intent-course-full-metrics §2.1）。 */
  metricValues: Record<string, number>
  enemyTotal: number
  startLives: number
  /** `--corpus-fmt replay` 时的逐局 replay 产物；full = null（旧路径零变化）。 */
  replay: ReplayArtifact | null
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
  /** `--corpus-fmt replay`：逐局录整帧输入（`InputRecorder`），不写 obs/scalars。
   *  缺省 full = 旧路径逐字节不变（不建 recorder、不 clone 世界、不算 tickHash）。 */
  corpusFmt: 'full' | 'replay' = 'full',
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
  const hasEntity = model.hasEntity === true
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
    entities?: Float32Array,
    entityMask?: Uint8Array,
  ): number => {
    model.intentForward(obs, scalars, inject, entities, entityMask)
    const { idx, logp } = sampleCat(model.intentLogits, mask, rng)
    // replay 的 obsHash 按**决策序**喂入（与 shard 的 obs 行序同源）。
    obsHasher?.update(obs)
    // 决策 tick 按**每次 pick** 记（不按帧去重）。`thought` 门保证每帧至多一次 `decide()`
    // ⇒ 列表严格递增（转换器按严格递增校验）；`while` 只是省掉「每帧查一次 Set」。
    if (recorder) decisionTickList.push(t)
    // 结算上一窗口（切换判定用新采样意图）。
    settle(idx, tick, false)
    // 记录新意图步。
    pending = {
      obs: obs.slice(),
      scalars: scalars.slice(),
      inject: inject.slice(),
      ...(hasEntity && entities && entityMask
        ? { entities: entities.slice(), entityMask: entityMask.slice() }
        : {}),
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

  // replay 语料（plan/intent-replay-corpus.plan.md D1）：录**整帧输入**，世界重建只由
  // frames 驱动（`replay-to-shard.ts` 的契约是「不重跑策略、不用 a_* 驱动」）。
  // startNew 必须在 loadStageData **之后**：initialSnapshot 要是「已加载关卡」的开局态。
  const recorder = corpusFmt === 'replay' ? new InputRecorder() : null
  recorder?.startNew(world)
  /**
   * `recordFrame` 的输入适配器：只读 `peekInput()` 快照。
   *
   * 不能直接把 `executor` 交给 `recordFrame` —— 它读 `getMoveDirection()`/`isFiring()`，
   * 而这两个方法在 `thought === false` 的帧上会**补一次 `decide()`**：多消费一次采样
   * RNG、多产一个意图样本，`decisionTicksList` 与 `nSamples` 立刻错位（P0 实测 98 vs 100，
   * 同一局 kills 4 → 13）。`peekInput()` 返回的仍是 Simulation **本 tick 实际消费**的值
   * （recordFrame 在 `sim.tick()` 之后、`endFrame()` 之前调用）。
   */
  const framesInput: InputLike | null = recorder
    ? {
        getMoveDirection: () => executor.peekInput().dir,
        isFiring: () => executor.peekInput().firing,
        wasItemPressed: () => false,
        endFrame: () => {},
        reset: () => {},
      }
    : null
  /** `obsHash` = `sha256(concat(obs_i))`（决策序）——converter 重建后的零容差对账判据。 */
  const obsHasher = recorder ? new Bun.CryptoHasher('sha256') : null
  /**
   * 决策 tick（相对 replay 帧序号）：converter 在这些帧的 **pre-tick** 世界编码 obs
   * （`replay-to-shard.ts` 的 `ticks[di] === t` 就位于 `sim.tick()` 之前）。
   * `rlPick` 在 `sim.tick()` 内部被调、此时世界还没推进 ⇒ 记录**当前帧号 t** 即同义。
   */
  const decisionTickList: number[] = []
  const obsHashHex = (): string => `sha256:${(obsHasher as Bun.CryptoHasher).digest('hex')}`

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
    if (framesInput) recorder!.recordFrame(framesInput)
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

  // ---- replay 产物（corpusFmt=full 时 rec=null，旧路径逐字节不变）----
  // `obsHash` = `sha256(concat(obs_i))`（决策序）——converter 重建后拿它做零容差对账，
  // 这是「replay 与 full 两种运输形态逐字节等价」的唯一机器判据。
  const rec = recorder?.finalize() ?? null
  const replayStage = customStage ? 0 : stageIdx
  const stageName = String(((stage as { name?: unknown })?.name ?? stageIdx) as string)
  const replay: ReplayArtifact | null = rec
    ? {
        file: serializeReplayFile({
          source: 'sim',
          seed,
          sim: {
            seed,
            difficulty,
            stageIndex: replayStage,
            stageName,
            outcome,
            status: replayTypeFromOutcome(outcome),
            maxTicks,
          },
          finalState: {
            score: scored.score,
            lives: world.lives,
            killCount: world.killCount,
            ticks: t,
          },
          initialSnapshot: rec.snapshot,
          frames: rec.frames,
          totalTicks: rec.tickCount,
          metadata: {
            stage: replayStage,
            stageName,
            difficulty,
            lives: world.lives,
            playerLevel: world.playerLevel,
            score: scored.score,
            killCount: world.killCount,
            enemiesTotal: tel.enemyTotal,
            playTimeMs: rec.tickCount * (1000 / 60),
            idCounterAtStart: rec.idCounterAtStart,
          },
          tickHashes: rec.tickHashes,
        }),
        meta: {
          version: 1,
          corpus_fmt: 'replay',
          /** intent 专属：converter 据此**不产** `extra.npy`（intent 清单里没有它）。 */
          mode: 'intent',
          ...(hasEntity
            ? {
                entitySchema: ENTITY_SCHEMA_MAJOR,
                entityTokens: ENTITY_TOKENS,
                entityFeatDim: ENTITY_FEAT_DIM,
                entityFingerprint: ENTITY_FINGERPRINT,
              }
            : {}),
          stage: replayStage,
          stageName,
          seed,
          difficulty,
          /** 意图线的决策周期 = replanEvery（converter 只在缺 `decisionTicksList` 时用它）。 */
          k: replanEvery,
          ticks: rec.tickCount,
          decisionTicks: decisionTickList.length,
          decisionTicksList: decisionTickList,
          nSamples: shard.n,
          obsHash: obsHashHex(),
          tickHashes: rec.tickHashes.length,
          /** intent 没有单独的录制计时（per-tick 有），给 0 保持字段集一致。 */
          recordMs: 0,
          codeSha: replayCodeSha(),
          initTick: 0,
        },
      }
    : null
  if (replay) replay.meta.bytes = Buffer.byteLength(replay.file, 'utf8')
  if (replay && decisionTickList.length !== shard.n) {
    throw new Error(
      `export-intent-rollout: 决策 tick ${decisionTickList.length} != 样本数 ${shard.n}` +
        '（一帧内多次 rlPick 或漏记 —— replay 的 obs 采点会与 shard 错位）',
    )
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
    hasEntity,
    score: scored.score,
    dims,
    telemetry: tel,
    metricValues: gameMetricValues(tel, world, t),
    enemyTotal: tel.enemyTotal,
    startLives: tel.startLives,
    replay,
  }
}

export function writeIntentShard(
  dir: string,
  d: ShardData,
  manifest: unknown,
  actDim: number = INTENT_DIM,
  corpusFmt: 'full' | 'replay' = 'full',
  replay: ReplayArtifact | null = null,
  entity = false,
): void {
  const N = d.n
  if (N === 0) return
  // replay 语料不产 obs/scalars（worker 的 `replay_converter.js` 重建）⇒ 连大缓冲都不分配：
  // 每样本 obs 是 11,492 B，1939 样本/局 ≈ 22 MB，省下来是白得的。
  const full = corpusFmt === 'full'
  const obs = full ? new Uint8Array(N * OBS_CHANNELS * BOARD * BOARD) : null
  const scalars = full ? new Float32Array(N * SCALAR_DIM) : null
  const injectDim = actDim + 1
  const inject = new Float32Array(N * injectDim)
  const a = new Uint8Array(N)
  const lp = new Float32Array(N)
  const value = new Float32Array(N)
  const reward = new Float32Array(N)
  const done = new Uint8Array(N)
  const mask = new Uint8Array(N * actDim)
  const dt = new Uint16Array(N)
  const entities = entity ? new Float32Array(N * ENTITY_TOKENS * ENTITY_FEAT_DIM) : null
  const entityMask = entity ? new Uint8Array(N * ENTITY_TOKENS) : null
  const maskRow = actDim === INTENT_DIM ? INTENT_MASK : OPTION_SLOT_MASK
  for (let i = 0; i < N; i++) {
    const s = d.steps[i]
    obs?.set(s.obs, i * OBS_CHANNELS * BOARD * BOARD)
    scalars?.set(s.scalars, i * SCALAR_DIM)
    inject.set(s.inject, i * injectDim)
    if (entity) {
      if (!s.entities || !s.entityMask) {
        throw new Error(`writeIntentShard: entity shard 第 ${i} 步缺 entities/entityMask`)
      }
      entities!.set(s.entities, i * ENTITY_TOKENS * ENTITY_FEAT_DIM)
      entityMask!.set(s.entityMask, i * ENTITY_TOKENS)
    }
    a[i] = s.a
    lp[i] = s.lp
    value[i] = s.value
    reward[i] = s.reward
    done[i] = s.done
    for (let j = 0; j < actDim; j++) mask[i * actDim + j] = maskRow[j]
    dt[i] = s.dt
  }
  if (obs && scalars) {
    writeNpy(`${dir}/obs.npy`, obs, [N, OBS_CHANNELS, BOARD, BOARD], 'u1')
    writeNpy(`${dir}/scalars.npy`, scalars, [N, SCALAR_DIM], 'f4')
  }
  writeNpy(`${dir}/inject.npy`, inject, [N, injectDim], 'f4')
  writeNpy(`${dir}/a_intent.npy`, a, [N], 'u1')
  writeNpy(`${dir}/lp_intent.npy`, lp, [N], 'f4')
  writeNpy(`${dir}/value.npy`, value, [N], 'f4')
  writeNpy(`${dir}/reward.npy`, reward, [N], 'f4')
  writeNpy(`${dir}/done.npy`, done, [N], 'u1')
  writeNpy(`${dir}/mask.npy`, mask, [N, actDim], 'u1')
  writeNpy(`${dir}/dt.npy`, dt, [N], 'u2')
  if (entities && entityMask) {
    writeNpy(`${dir}/entities.npy`, entities, [N, ENTITY_TOKENS, ENTITY_FEAT_DIM], 'f4')
    writeNpy(`${dir}/entity_mask.npy`, entityMask, [N, ENTITY_TOKENS], 'u1')
  }
  if (replay) {
    writeFileSync(`${dir}/replay.json`, replay.file)
    writeFileSync(`${dir}/replay_meta.json`, JSON.stringify(replay.meta, null, 2))
  }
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
  /** `--target-mode` 是否显式给过（6 维 option 线 fail-closed）。 */
  let targetModeGiven = false
  /** `full` = 旧路径（obs/scalars 直接落盘）；`replay` = 只落小字段 + replay 两成员。 */
  let corpusFmt: 'full' | 'replay' = 'full'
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
    else if (args[i] === '--corpus-fmt') {
      const v = args[++i]
      if (v !== 'full' && v !== 'replay') {
        console.error(`[export-intent-rollout] --corpus-fmt 非法（${v}；只认 full|replay）`)
        process.exit(2)
      }
      corpusFmt = v
    } else if (args[i] === '--target-mode') {
      const v = args[++i]
      if (v !== 'nearest' && v !== 'defense') {
        console.error(`[export-intent-rollout] --target-mode 非法（${v}；只认 nearest|defense）`)
        process.exit(2)
      }
      targetMode = v
      targetModeGiven = true
    }
  }
  const stages = parseRange(stagesStr)
  const seeds = parseRange(seedsStr)
  mkdirSync(outDir, { recursive: true })
  const weightsText = readFileSync(weightsPath, 'utf8')
  // fail-closed（2026-12-03）：6 槽 option 线的 target 规则必须显式。缺省 nearest 曾让
  // defense 训练的权重在节点静默按 nearest 采样（本机 defense / 节点 nearest = 混语料）。
  // 8 维 legacy intent 不消费该规则，保持可选（旧命令逐字节不变）。
  if (buildIntentModelFromText(weightsText).intentDim === OPTION_DIM && !targetModeGiven) {
    console.error(
      '[export-intent-rollout] 6 维 option 权重必须显式给 --target-mode <nearest|defense>',
    )
    process.exit(2)
  }

  const outcomes: Record<string, number> = {}
  let totalSamples = 0
  let totalTicks = 0
  let wins = 0
  let totalKills = 0
  // 动作维由首个 run 的权重 arch.intentDim 决定（全部 run 共用同一 weights 文件）。
  let actDim = 0
  let optionLine = false
  let entityTokensOut = 0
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
        corpusFmt,
      )
      if (actDim === 0) {
        actDim = res.actDim
        optionLine = res.optionLine
        entityTokensOut = res.hasEntity ? ENTITY_TOKENS : 0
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
        ...(res.hasEntity
          ? {
              entitySchema: ENTITY_SCHEMA_MAJOR,
              entityTokens: ENTITY_TOKENS,
              entityFeatDim: ENTITY_FEAT_DIM,
              entityFingerprint: ENTITY_FINGERPRINT,
            }
          : {}),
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
        // 语料形态（plan/intent-replay-corpus.plan.md）：只有 replay 才写，full 逐字节不变。
        // 发布端 `_shard_files_for` / `payload_slim` 都按这个键分派。
        ...(corpusFmt === 'replay' ? { corpus_fmt: 'replay' } : {}),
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
      if (res.shard.n > 0)
        writeIntentShard(
          `${outDir}/${shardName}`,
          res.shard,
          manifest,
          actDim,
          corpusFmt,
          res.replay,
          res.hasEntity,
        )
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
    ...(entityTokensOut > 0
      ? {
          entitySchema: ENTITY_SCHEMA_MAJOR,
          entityTokens: entityTokensOut,
          entityFeatDim: ENTITY_FEAT_DIM,
          entityFingerprint: ENTITY_FINGERPRINT,
        }
      : {}),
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
    const packEntity = Number(lastManifest?.entityTokens ?? 0) > 0
    const entries = intentShardFiles(corpusFmt, packEntity).map((name) => ({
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
