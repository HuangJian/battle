/**
 * export-option-low-rollout.ts — P′-4c option-conditioned 低层头的 per-tick rollout 采集器。
 *
 * 与 `export-intent-rollout.ts`（option 步 semi-MDP）不同：低层 head **每 tick** 决策。
 * 每拍：
 *   1. `HierOptionExecutor` 给出执行器动作 `a_exec`（option 层只在 replan 帧换槽）；
 *   2. 同一份 obs/scalars/extra + 16 维 context（option one-hot + age/120 + a_exec 因素）
 *      喂 `OptionLowNet` → 24 联合 logits + value；
 *   3. 行为分布 `μ = (1−α)·one-hot(a_exec) + α·π_head`，`π_head = softmax(logits+log prior)`
 *      （全部数学在 `src/nn/option-low.ts`，不在本文件重写）；
 *   4. 从 μ 采样 `a_low`，经 v6 hold/fire 契约施加到 Simulation；
 *   5. 落盘 `a_exec / a_low / μ_old / lp_head_old / option_ctx / mask`。
 *
 * ★ 奖励：**不在 TS 算**（`biz/reward_library.py` 是唯一定义源）。本采集器落
 *   `metrics.npy` `[N+1,METRICS_DIM]`（每 tick 一行 + 终局行），P3 训练侧按课程公式
 *   求 Φ 后差分 —— 与 per-tick R3 同一条链；与 plan 初稿的 `reward.npy` 差异见该 plan §4。
 *
 * ★ mask：**只记录、不参与采样**。P0 的 μ 是精确行为分布（logp/ratio 良定义）；
 *   若把 9 槽掩码乘进 μ 再归一，记录的 μ_old 不再是采样分布，PPO 比率立刻错。
 *   24 个动作本身全部可执行（fire-not-ready 只是空放），掩码留给训练侧做诊断/正则。
 *
 * 确定性：采样 RNG = mulberry32(seed ^ 0x85ebca6b)，与 world.rng / God-AI RNG 分离；
 * 同 (stage,seed) 双跑逐字节一致。
 *
 * Usage:
 *   bun tools/sim/export-option-low-rollout.ts \
 *     --option-weights nn-training/weights/hier-option-def/hier-option-def.it408.20261130-080026.json \
 *     --weights tmp/option-low-warm/weights.json \
 *     --out tmp/option-low-traj/it1 --stages 0-3 --seeds 0-3 --alpha 0.5 \
 *     --difficulty hard --target-mode defense
 */
import { World } from '../../src/game/World'
import { Simulation } from '../../src/game/Simulation'
import type { InputLike } from '../../src/game/Input'
import type { Direction } from '../../src/constants'
import { decodeStageGrid } from '../../src/nn/config-stage'
import { DIFFICULTIES } from '../../src/config/difficulty'
import { RULES, DEFAULT_RULES } from '../../src/config/rules'
import { STAGES } from '../../src/config/stages'
import { START_LIVES } from '../../src/constants'
import {
  BOARD,
  OBS_CHANNELS,
  OBS_SCHEMA_MAJOR,
  ObsEncoder,
  computeMasks,
} from '../../src/nn/obs-encoder'
import { POLICY_EXTRA_DIM } from '../../src/nn/policy-extra'
import { decodeMove4 } from '../../src/nn/action-space-v6'
import {
  buildIntentModelFromText,
  buildOptionLowModelFromText,
  type OptionLowModelLike,
} from '../../src/nn/infer'
import { HierOptionExecutor } from '../../src/nn/hier-option-executor'
import { OPTION_DIM, type OptionTargetMode } from '../../src/ai/intent/options'
import {
  OPTION_LOW_ACTION_DIM,
  OPTION_LOW_CONTEXT_DIM,
  OPTION_LOW_FINGERPRINT,
  decodeLowAction,
  encodeOptionLowContext,
  execPrior,
  executorActionIndex,
  headProbs,
  jointMaskFromHeads,
  mixtureProbs,
  sampleFromProbs,
} from '../../src/nn/option-low'
import { npyBytes, writeNpy, type NpyDtype } from '../../src/nn/npy'
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { buildPack, serviceElapsedSec, type PackEntry } from './pack-container'
import { runServe } from './serve-loop'
import { RNG } from '../../src/utils/RNG'
import {
  METRICS_DIM,
  METRICS_VERSION,
  buildMetricsRow,
  createTelemetry,
  gameMetricValues,
  observeGameEvents,
  observeGameTick,
  type GameTelemetry,
  type Telemetry,
} from './rollout-telemetry'
import { sampleBasePressure } from '../../src/nn/danger-metrics'
import { InputRecorder } from '../../src/replay/InputRecorder'
import { serializeReplayFile } from '../../src/replay/file'
import { replayTypeFromOutcome } from '../../src/replay/types'
import { computeCodeHash } from '../../sampler/codehash-files'

const MAX_TICKS = 36000
const DEFAULT_REPLAN = 30

/** shard 文件清单（顺序 = writeOptionLowShard 的落盘顺序）。 */
export const OPTION_LOW_SHARD_FILES = [
  'obs.npy',
  'scalars.npy',
  'extra.npy',
  'option_ctx.npy',
  'a_exec.npy',
  'a_low.npy',
  'mu_old.npy',
  'lp_head_old.npy',
  'value.npy',
  'metrics.npy',
  'done.npy',
  'dt.npy',
  'mask.npy',
] as const

/**
 * `corpus_fmt=replay` 的结果文件集：去掉三张 obs 张量（worker 从 replay 重建）+ replay 两成员。
 * 必须与 Python `common/shard.py::option_low_replay_shard_files` 逐项一致——发布端按那份清单
 * 校验 pack entries，多/少一个都会被整包剔。
 */
export const OPTION_LOW_REPLAY_SHARD_FILES = [
  ...OPTION_LOW_SHARD_FILES.filter(
    (n) => n !== 'obs.npy' && n !== 'scalars.npy' && n !== 'extra.npy',
  ),
  'replay.json',
  'replay_meta.json',
] as const

/** 空占位：replay 档不保留逐 tick 的 obs/scalars/extra（36k tick × 51 KB 会顶到 GB）。 */
const EMPTY_U8 = new Uint8Array(0)
const EMPTY_F32 = new Float32Array(0)

// ---- replay_meta.codeSha（审计字段）：launcher 给 --code-sha 就用，否则本进程现算 ----
let replayCodeShaOverride = ''
let replayCodeShaMemo: string | null = null
function replayCodeSha(): string {
  if (replayCodeShaOverride) return replayCodeShaOverride
  if (replayCodeShaMemo === null) {
    try {
      replayCodeShaMemo = computeCodeHash()
    } catch {
      replayCodeShaMemo = ''
    }
  }
  return replayCodeShaMemo
}

// ---- 轻量可复现 PRNG（mulberry32）——与采集/执行器 RNG 分离 ----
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

/** μ 上采样（不做 mask；理由见文件头）。采样规则唯一实现 = `sampleFromProbs`。 */
export function sampleMu(mu: Float32Array, rng: () => number): number {
  return sampleFromProbs(mu, rng())
}

/** 把 24 联合动作施加到 World 的 InputLike（v6 hold/fire 契约）。 */
class LowActionInput implements InputLike {
  private moveDir: Direction | null = null
  private firing = false
  private holding = false
  private fireBefore = false

  setAction(index: number): void {
    const a = decodeLowAction(index)
    // hold=1 = 转向 move 但不前进（SimulationPlayer 的 v6 语义）。
    this.moveDir = decodeMove4(a.move)
    this.holding = a.hold === 1
    this.fireBefore = a.fire === 1
    this.firing = a.fire !== 0
  }

  getMoveDirection(): Direction | null {
    return this.moveDir
  }
  isFiring(): boolean {
    return this.firing
  }
  isHolding(): boolean {
    return this.holding
  }
  isFireBeforeTurn(): boolean {
    return this.fireBefore
  }
  usesHoldFire3(): boolean {
    return true
  }
  wasItemPressed(): false {
    return false
  }
  endFrame(): void {
    /* 无脉冲输入 */
  }
  reset(): void {
    this.moveDir = null
    this.firing = false
    this.holding = false
    this.fireBefore = false
  }
}

export interface OptionLowStep {
  obs: Uint8Array
  scalars: Float32Array
  extra: Float32Array
  ctx: Float32Array
  aExec: number
  aLow: number
  muOld: number
  lpHead: number
  value: number
  mask: Uint8Array
  done: number
}

export interface ShardData {
  steps: OptionLowStep[]
  /** 每 tick 一行 + 终局行（[N+1][METRICS_DIM]；奖励由 Python 公式引擎算）。 */
  metrics: number[][]
  n: number
}

function newShard(): ShardData {
  return { steps: [], metrics: [], n: 0 }
}

export interface ReplayArtifact {
  /** `.replay` 文件正文（JSON 字符串；磁盘/内存共用同一份字节）。 */
  file: string
  /** `replay_meta.json`（诊断/闸门用；不参与 frames 解码）。 */
  meta: Record<string, unknown>
}

export interface RunResult {
  shard: ShardData
  /** replay 档的产物；full 档 = null（旧路径零变化）。 */
  replay: ReplayArtifact | null
  outcome: string
  ticks: number
  win: boolean
  kills: number
  /** 每 tick 的当前槽计数（下标 0 = 未承诺，1..6 = 槽+1）。 */
  slotTickCounts: number[]
  alpha: number
  telemetry: Telemetry
  metricValues: Record<string, number>
  enemyTotal: number
  startLives: number
}

/**
 * 单局采集。`optionWeightsText` = 上层 option 策略（intentDim 必须 = 6）；
 * `lowWeightsText` = option-low 权重（`arch.kind='option-low'`）。
 */
export function runOne(
  stageIdx: number,
  stage: unknown,
  seed: number,
  difficulty: string,
  maxTicks: number,
  optionWeightsText: string,
  lowWeightsText: string,
  replanEvery: number,
  alpha: number,
  customStage = false,
  targetMode: OptionTargetMode = 'nearest',
  corpusFmt: 'full' | 'replay' = 'full',
): RunResult {
  if (!(alpha >= 0 && alpha <= 1)) {
    throw new Error(`export-option-low-rollout: alpha 必须在 [0,1]，收到 ${alpha}`)
  }
  const world = new World()
  world.rng.reseed(seed)
  world.difficultyKey = difficulty
  world.difficulty = DIFFICULTIES[difficulty] ?? DIFFICULTIES['classic']
  world.rules = RULES[difficulty] ?? DEFAULT_RULES
  world.playerLevel = world.difficulty?.playerStartLevel ?? 0
  world.lives = world.difficulty?.startLives ?? START_LIVES

  // 上层 option 策略（只用于取槽/执行器动作；不参与低层采样）。
  const optionModel = buildIntentModelFromText(optionWeightsText)
  if (optionModel.intentDim !== OPTION_DIM) {
    throw new Error(
      `export-option-low-rollout: --option-weights 的 intentDim=${optionModel.intentDim}，` +
        `必须 ${OPTION_DIM}（option 联合槽）`,
    )
  }
  const lowModel: OptionLowModelLike = buildOptionLowModelFromText(lowWeightsText)
  if (!lowModel.hasOptionLow) {
    throw new Error('export-option-low-rollout: --weights 必须是 arch.kind=option-low 权重')
  }

  const encoder = new ObsEncoder()
  const lowInput = new LowActionInput()
  const executor = new HierOptionExecutor(world, {
    weightsText: optionWeightsText,
    rng: new RNG((seed ^ 0x9e3779b9) >>> 0),
    replanEvery,
    targetMode,
  })
  const sim = new Simulation(world, lowInput)
  world.loadStageData(stage as never, customStage ? 0 : stageIdx)

  // replay 档：逐 tick 录制实际执行的输入（整局唯一真源），obs/scalars/extra 由 worker
  // 的 `replay-to-shard` 从 replay 重建。full 档不建 recorder（旧路径逐字节不变）。
  const recorder = corpusFmt === 'replay' ? new InputRecorder() : null
  const obsHasher = recorder ? new Bun.CryptoHasher('sha256') : null
  const recordT0 = recorder ? performance.now() : 0
  recorder?.startNew(world)
  const keepObs = corpusFmt === 'full'

  // 全量指标面 + 逐 tick 观测状态（同一对象：events/tick 与 metrics 不各记一套计数）。
  const tel: Telemetry & GameTelemetry = {
    ...createTelemetry(world, stage),
    prevCell: null,
    seenPuIds: new Set<number>(),
    prevLivePuIds: new Set<number>(),
  }
  const shard = newShard()
  const rng = mulberry32((seed ^ 0x85ebca6b) >>> 0)
  const ctx = new Float32Array(OPTION_LOW_CONTEXT_DIM)
  const slotTickCounts = Array.from({ length: OPTION_DIM + 1 }, () => 0)

  let t = 0
  let outcome: string = 'timeout'

  while (t < maxTicks) {
    // 1) 执行器动作（replan 帧会在这里换槽；非 replan 帧走 God-AI reflex）。
    const execDir = executor.getMoveDirection()
    const execFire = executor.isFiring()
    const facing: Direction = world.player?.dir ?? 'up'
    const aExec = executorActionIndex(execDir, execFire, false, facing)

    // 2) 低层输入 = obs/scalars/extra + context。
    encoder.encode(world)
    // obsHash 的规格 = `sha256(concat(obs_i))`（每 tick 一个决策样本，逐 tick 喂与整块等价）。
    obsHasher?.update(encoder.obs)
    const slot = executor.optionSlotIndex()
    const age = executor.optionAgeTicks()
    encodeOptionLowContext(ctx, slot, age, aExec)
    lowModel.optionLowForward(encoder.obs, encoder.scalars, encoder.extra, ctx)

    // 3) μ + 采样。
    const prior = execPrior(aExec)
    const head = headProbs(lowModel.optionLowLogits, prior)
    const mu = mixtureProbs(aExec, head, alpha)
    const aLow = sampleMu(mu, rng)

    // 4) 联合 mask（只记录）。
    const masks = computeMasks(world, true)
    const mask = jointMaskFromHeads(masks.hold, masks.move, masks.fire)

    // 5) 指标行（pre-tick，与 per-tick shard 同刻）。
    shard.metrics.push(buildMetricsRow(t, world, tel))
    slotTickCounts[slot < 0 ? 0 : slot + 1]++
    shard.steps.push({
      obs: keepObs ? encoder.obs.slice() : EMPTY_U8,
      scalars: keepObs ? encoder.scalars.slice() : EMPTY_F32,
      extra: keepObs ? encoder.extra.slice() : EMPTY_F32,
      ctx: ctx.slice(),
      aExec,
      aLow,
      muOld: mu[aLow],
      lpHead: Math.log(head[aLow] + 1e-8),
      value: lowModel.optionLowValue[0],
      mask,
      done: 0,
    })
    shard.n++

    // 6) 施加 a_low 并推进一 tick；执行器按 tick 重置 thought。
    lowInput.setAction(aLow)
    sim.tick()
    executor.endFrame()

    // 7) 逐 tick telemetry（与 per-tick 采集器同口径）。
    const events = world.consumeEvents()
    const tally = observeGameEvents(tel, events, t)
    observeGameTick(tel, world, tally, { tick: t + 1, pressure: sampleBasePressure(world) })
    // 录制本 tick 的执行输入（sim.tick 之后、下一次 setAction 之前 ⇒ 与 converter 同相位）。
    recorder?.recordFrame(lowInput)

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
  const kills = world.killCount

  // 终局：末样本 done=1 + 终局指标行（[N+1] 契约）。
  if (shard.n > 0) shard.steps[shard.n - 1].done = 1
  shard.metrics.push(buildMetricsRow(t, world, tel))

  // replay 档：局末统一落成同一份文本（与 export-rl-rollout 同契约）。
  const recordMs = recorder ? performance.now() - recordT0 : 0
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
            score: 0,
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
            score: 0,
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
          /** 转换器的语料线判据（与 `collector`/`a_low.npy` 任一命中即 option-low）。 */
          mode: 'option-low',
          stage: replayStage,
          stageName,
          seed,
          difficulty,
          /** 低层 head 每 tick 决策 ⇒ 均匀 k=1（显式 decisionTicksList 只会白涨体积）。 */
          k: 1,
          ticks: rec.tickCount,
          decisionTicks: shard.n,
          nSamples: shard.n,
          obsHash: obsHasher ? `sha256:${obsHasher.digest('hex')}` : null,
          tickHashes: rec.tickHashes.length,
          recordMs: +recordMs.toFixed(1),
          codeSha: replayCodeSha(),
          initTick: 0,
        },
      }
    : null
  if (replay) replay.meta.bytes = Buffer.byteLength(replay.file, 'utf8')

  return {
    shard,
    replay,
    outcome,
    ticks: t,
    win: outcome === 'stage_clear',
    kills,
    slotTickCounts,
    alpha,
    telemetry: tel,
    metricValues: gameMetricValues(tel, world, t),
    enemyTotal: tel.enemyTotal,
    startLives: tel.startLives,
  }
}

/**
 * 落盘一局 shard（行宽一律由编码器/契约常量派生）。
 *
 * `corpusFmt='replay'`：不落 obs/scalars/extra（worker 的 `replay-to-shard` 从 replay
 * 重建），其余 10 张标签与 full 档逐字节同源；`replay` 产物同时落 replay 两成员。
 */
interface ShardFileNpy {
  name: string
  view: ArrayBufferView
  shape: number[]
  dtype: NpyDtype
}
interface ShardFileText {
  name: string
  text: string
}
type ShardFile = ShardFileNpy | ShardFileText

/** 把一局 shard 序列化成内存文件表；落盘与 `--pack-memory` 共用这一份（字节同源）。 */
function optionLowShardFiles(
  d: ShardData,
  replay: ReplayArtifact | null,
  corpusFmt: 'full' | 'replay',
): { n: number; files: ShardFile[] } {
  const N = d.n
  if (N === 0) return { n: 0, files: [] }
  if (d.metrics.length !== N + 1) {
    throw new Error(
      `writeOptionLowShard: metrics 行数 ${d.metrics.length} != N+1=${N + 1}（决策行 + 终局行）`,
    )
  }
  const withObs = corpusFmt === 'full'
  const S = withObs ? d.steps[0].scalars.length : 0
  const obs = withObs ? new Uint8Array(N * OBS_CHANNELS * BOARD * BOARD) : null
  const scalars = withObs ? new Float32Array(N * S) : null
  const extra = withObs ? new Float32Array(N * POLICY_EXTRA_DIM) : null
  const optionCtx = new Float32Array(N * OPTION_LOW_CONTEXT_DIM)
  const aExec = new Uint8Array(N)
  const aLow = new Uint8Array(N)
  const muOld = new Float32Array(N)
  const lpHead = new Float32Array(N)
  const value = new Float32Array(N)
  const done = new Uint8Array(N)
  const dt = new Uint16Array(N)
  const mask = new Uint8Array(N * OPTION_LOW_ACTION_DIM)
  const metrics = new Float32Array((N + 1) * METRICS_DIM)

  for (let i = 0; i < N; i++) {
    const s = d.steps[i]
    if (withObs && obs && scalars && extra) {
      if (s.scalars.length !== S) {
        throw new Error(`writeOptionLowShard: 第 ${i} 步 scalars 宽度 ${s.scalars.length} != ${S}`)
      }
      obs.set(s.obs, i * OBS_CHANNELS * BOARD * BOARD)
      scalars.set(s.scalars, i * S)
      extra.set(s.extra, i * POLICY_EXTRA_DIM)
    }
    optionCtx.set(s.ctx, i * OPTION_LOW_CONTEXT_DIM)
    aExec[i] = s.aExec
    aLow[i] = s.aLow
    muOld[i] = s.muOld
    lpHead[i] = s.lpHead
    value[i] = s.value
    done[i] = s.done
    dt[i] = 1
    mask.set(s.mask, i * OPTION_LOW_ACTION_DIM)
  }
  for (let i = 0; i <= N; i++) {
    const row = d.metrics[i]
    for (let j = 0; j < METRICS_DIM; j++) metrics[i * METRICS_DIM + j] = row[j]
  }

  const files: ShardFile[] = []
  if (obs && scalars && extra) {
    files.push(
      { name: 'obs.npy', view: obs, shape: [N, OBS_CHANNELS, BOARD, BOARD], dtype: 'u1' },
      { name: 'scalars.npy', view: scalars, shape: [N, S], dtype: 'f4' },
      { name: 'extra.npy', view: extra, shape: [N, POLICY_EXTRA_DIM], dtype: 'f4' },
    )
  }
  files.push(
    { name: 'option_ctx.npy', view: optionCtx, shape: [N, OPTION_LOW_CONTEXT_DIM], dtype: 'f4' },
    { name: 'a_exec.npy', view: aExec, shape: [N], dtype: 'u1' },
    { name: 'a_low.npy', view: aLow, shape: [N], dtype: 'u1' },
    { name: 'mu_old.npy', view: muOld, shape: [N], dtype: 'f4' },
    { name: 'lp_head_old.npy', view: lpHead, shape: [N], dtype: 'f4' },
    { name: 'value.npy', view: value, shape: [N], dtype: 'f4' },
    { name: 'metrics.npy', view: metrics, shape: [N + 1, METRICS_DIM], dtype: 'f4' },
    { name: 'done.npy', view: done, shape: [N], dtype: 'u1' },
    { name: 'dt.npy', view: dt, shape: [N], dtype: 'u2' },
    { name: 'mask.npy', view: mask, shape: [N, OPTION_LOW_ACTION_DIM], dtype: 'u1' },
  )
  if (replay) {
    files.push({ name: 'replay.json', text: replay.file })
    files.push({ name: 'replay_meta.json', text: JSON.stringify(replay.meta, null, 2) })
  }
  return { n: N, files }
}

export function writeOptionLowShard(
  dir: string,
  d: ShardData,
  manifest: unknown,
  replay: ReplayArtifact | null = null,
  corpusFmt: 'full' | 'replay' = 'full',
): void {
  const { n, files } = optionLowShardFiles(d, replay, corpusFmt)
  if (n === 0) return
  mkdirSync(dir, { recursive: true })
  for (const f of files) {
    if ('text' in f) writeFileSync(`${dir}/${f.name}`, f.text)
    else writeNpy(`${dir}/${f.name}`, f.view, f.shape, f.dtype)
  }
  writeFileSync(`${dir}/manifest.json`, JSON.stringify(manifest, null, 2))
}

/**
 * `--pack-memory` 的 entry 表：不落 shard，直接把同一份序列化结果交给 BCV2。
 * 与 `writeOptionLowShard` 落盘后再读逐字节相同（同一个 `npyHeader` / JSON 序列化）。
 */
export function optionLowShardEntries(
  d: ShardData,
  replay: ReplayArtifact | null,
  corpusFmt: 'full' | 'replay',
): PackEntry[] {
  return optionLowShardFiles(d, replay, corpusFmt).files.map((f) =>
    'text' in f
      ? { name: f.name, data: Buffer.from(f.text) }
      : { name: f.name, data: npyBytes(f.view, f.shape, f.dtype) },
  )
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
  let outDir = 'tmp/option-low-traj'
  let difficulty = 'hard'
  let stagesStr = '0-3'
  let seedsStr = '0-3'
  let maxTicks = MAX_TICKS
  let weightsPath = 'tmp/option-low-warm/weights.json'
  let optionWeightsPath = ''
  let replan = DEFAULT_REPLAN
  let alpha = 0.5
  let targetMode: OptionTargetMode = 'nearest'
  /** `--target-mode` 是否显式给过（本导出器恒为 option 线 ⇒ 必填）。 */
  let targetModeGiven = false
  let stageJson = ''
  let courseFp = ''
  let wver = ''
  let nodeLabel = ''
  let corpusFmt: 'full' | 'replay' = 'full'
  let codeShaArg = ''
  let optionWver = ''
  // v3.6 结果容器（sampler-agent 专用）：--pack <path> 在子进程内组装 BCV2。
  let packPath = ''
  // P6（2026-12-01）：不落 shard，直接把内存里的序列化结果装进容器。
  let packMemory = false
  const t0 = Date.now()
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === '--out') outDir = argv[++i]
    else if (argv[i] === '--difficulty') difficulty = argv[++i]
    else if (argv[i] === '--stages') stagesStr = argv[++i]
    else if (argv[i] === '--seeds') seedsStr = argv[++i]
    else if (argv[i] === '--max-ticks') maxTicks = parseInt(argv[++i], 10)
    else if (argv[i] === '--weights') weightsPath = argv[++i]
    else if (argv[i] === '--option-weights') optionWeightsPath = argv[++i]
    else if (argv[i] === '--replan') replan = parseInt(argv[++i], 10)
    else if (argv[i] === '--alpha') alpha = parseFloat(argv[++i])
    else if (argv[i] === '--stage-json') stageJson = argv[++i]
    else if (argv[i] === '--course-fp') courseFp = argv[++i]
    else if (argv[i] === '--wver') wver = argv[++i]
    else if (argv[i] === '--node-label') nodeLabel = argv[++i]
    else if (argv[i] === '--code-sha') codeShaArg = argv[++i]
    else if (argv[i] === '--option-wver') optionWver = argv[++i]
    else if (argv[i] === '--pack') packPath = argv[++i]
    else if (argv[i] === '--pack-memory') packMemory = true
    else if (argv[i] === '--service-started-at-ms') {
      // serviceElapsedSec 自己从 argv 取接单时刻；这里只吃掉值，避免落到未知 token。
      i += 1
    } else if (argv[i] === '--corpus-fmt') {
      const v = argv[++i]
      if (v !== 'full' && v !== 'replay') {
        console.error(`[export-option-low-rollout] --corpus-fmt 非法（${v}；只认 full|replay）`)
        process.exit(2)
      }
      corpusFmt = v
    } else if (argv[i] === '--target-mode') {
      const v = argv[++i]
      if (v !== 'nearest' && v !== 'defense') {
        console.error(
          `[export-option-low-rollout] --target-mode 非法（${v}；只认 nearest|defense）`,
        )
        process.exit(2)
      }
      targetMode = v
      targetModeGiven = true
    }
  }
  // fail-closed（2026-12-03）：本导出器恒为 option 线 ⇒ target 规则必须显式。
  // 漏拼不会报错，只会让节点静默跑 nearest（与本机腿混语料）。
  if (!targetModeGiven) {
    console.error(
      '[export-option-low-rollout] 必须显式给 --target-mode <nearest|defense>（不许静默 nearest）',
    )
    process.exit(2)
  }
  replayCodeShaOverride = codeShaArg
  if (!optionWeightsPath) {
    console.error('[export-option-low-rollout] 必须给 --option-weights（上层 option 策略）')
    process.exit(2)
  }
  const stages = parseRange(stagesStr)
  const seeds = parseRange(seedsStr)
  // 容器只认单局；提前到跑局之前，`--pack-memory` 才不会在多局时白跑再抛。
  if (packPath && (stages.length !== 1 || seeds.length !== 1)) {
    throw new Error('[export-option-low-rollout] --pack requires exactly one stage and one seed')
  }
  mkdirSync(outDir, { recursive: true })
  const weightsText = readFileSync(weightsPath, 'utf8')
  const optionWeightsText = readFileSync(optionWeightsPath, 'utf8')

  const outcomes: Record<string, number> = {}
  let totalSamples = 0
  let totalTicks = 0
  let wins = 0
  let totalKills = 0
  const slotAcc = Array.from({ length: OPTION_DIM + 1 }, () => 0)
  const perGame: string[] = []
  // --pack 的单局来源：只有真正产出的那一局才有（0 样本 = 无 shard，见文件尾）。
  let lastShardName = ''
  let lastShardManifest: Record<string, unknown> | null = null
  let lastShardEntries: PackEntry[] = []

  for (const si of stages) {
    const baseStage = STAGES[si]
    if (!stageJson && !baseStage) {
      perGame.push(`[SKIP] stage ${si}: not found`)
      continue
    }
    for (const seed of seeds) {
      const stage = stageJson ? decodeStageGrid(stageJson, si, seed) : baseStage!
      const res = runOne(
        si,
        stage,
        seed,
        difficulty,
        maxTicks,
        optionWeightsText,
        weightsText,
        replan,
        alpha,
        !!stageJson,
        targetMode,
        corpusFmt,
      )
      outcomes[res.outcome] = (outcomes[res.outcome] ?? 0) + 1
      if (res.win) wins++
      totalKills += res.kills
      for (let j = 0; j < slotAcc.length; j++) slotAcc[j] += res.slotTickCounts[j]
      const shardName = `rl_s${si}_seed${seed}`
      const manifest = {
        schemaMajor: OBS_SCHEMA_MAJOR,
        collector: 'OPTION-LOW-RL',
        policy: 'hier-option-low',
        vocab: 'optionlow24',
        actionDim: OPTION_LOW_ACTION_DIM,
        contextDim: OPTION_LOW_CONTEXT_DIM,
        alpha,
        optionFingerprint: OPTION_LOW_FINGERPRINT,
        // 奖励：Python 公式引擎按 metrics.npy 算（本文件不算 reward）。
        rewardVia: 'metrics.npy',
        // 发布端行宽门与 Python 装载器都读 snake_case（与 export-rl-rollout 同规）；
        // camelCase 会让每份 shard 被当「缺字段」剔掉（2026-12-01 G3 首轮现场）。
        metrics_version: METRICS_VERSION,
        metricsDim: METRICS_DIM,
        metricsCadence: 'tick',
        maskApplied: false,
        difficulty,
        stage: si,
        seed,
        outcome: res.outcome,
        ticks: res.ticks,
        nSamples: res.shard.n,
        replan,
        ...(corpusFmt === 'replay' ? { corpus_fmt: 'replay' } : {}),
        ...(targetMode === 'defense' ? { targetMode } : {}),
        kills: res.kills,
        slotTickCounts: res.slotTickCounts,
        playerDamageTaken: res.telemetry.playerDamageTaken,
        playerDeaths: res.telemetry.playerDeaths,
        powerUpsCollected: res.telemetry.powerUpsCollected,
        powerUpsSpawned: res.telemetry.powerUpsSpawned,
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
        ...(stageJson ? { customStages: '1' } : {}),
        ...(courseFp ? { course_fp: courseFp } : {}),
        ...(wver ? { wver, node: nodeLabel } : {}),
        // 两层权重的第二层血缘（P′-4c 集群 rollout）：错配检查靠它，不能省。
        ...(optionWver ? { option_wver: optionWver } : {}),
      }
      if (res.shard.n > 0) {
        if (packPath && packMemory) {
          lastShardEntries = optionLowShardEntries(res.shard, res.replay, corpusFmt)
        } else {
          writeOptionLowShard(`${outDir}/${shardName}`, res.shard, manifest, res.replay, corpusFmt)
        }
        lastShardName = shardName
        lastShardManifest = manifest as Record<string, unknown>
      }
      totalSamples += res.shard.n
      totalTicks += res.ticks
      perGame.push(
        `[OK] s${si} seed${seed} samples=${res.shard.n} outcome=${res.outcome} ticks=${res.ticks} win=${res.win} kills=${res.kills}`,
      )
    }
  }

  const total = seeds.length * stages.length
  const winRate = total > 0 ? wins / total : 0
  const summary = {
    collector: 'OPTION-LOW-RL',
    policy: 'hier-option-low',
    vocab: 'optionlow24',
    actionDim: OPTION_LOW_ACTION_DIM,
    contextDim: OPTION_LOW_CONTEXT_DIM,
    alpha,
    optionFingerprint: OPTION_LOW_FINGERPRINT,
    rewardVia: 'metrics.npy',
    metrics_version: METRICS_VERSION,
    metricsDim: METRICS_DIM,
    metricsCadence: 'tick',
    difficulty,
    stages,
    seeds,
    games: total,
    winRate: +winRate.toFixed(4),
    outcomes,
    totalSamples,
    totalTicks,
    totalKills,
    replan,
    ...(targetMode === 'defense' ? { targetMode } : {}),
    slotTickCounts: slotAcc,
    ...(wver ? { wver, node: nodeLabel } : {}),
    ...(optionWver ? { option_wver: optionWver } : {}),
    ...(courseFp ? { course_fp: courseFp } : {}),
  }
  console.log(perGame.join('\n'))
  console.log(`\n=== P'-4c option-low per-tick rollout ===`)
  console.log(`games=${total} winRate=${winRate.toFixed(4)} outcomes=${JSON.stringify(outcomes)}`)
  console.log(`totalSamples=${totalSamples} totalTicks=${totalTicks} totalKills=${totalKills}`)
  console.log(`slotTickCounts=${JSON.stringify(slotAcc)}`)
  console.log(`shards under: ${outDir}  (reward = metrics.npy via Python formula engine)`)
  writeFileSync(`${outDir}/_rl_report.json`, JSON.stringify(summary, null, 2))

  // ---- BCV2 结果容器（v3.6，sampler-agent 专用；本机直跑不带 --pack 时完全无感）----
  if (packPath) {
    if (!lastShardManifest || !lastShardName) {
      // 0 样本（maxTicks/关卡无效）⇒ 不产半包：agent 侧会把它当确定性失败，响亮好过空包。
      throw new Error(
        `[export-option-low-rollout] --pack: no shards written for s${stages[0]}/seed${seeds[0]} ` +
          '(0 samples — check maxTicks/stage validity)',
      )
    }
    const names: readonly string[] =
      corpusFmt === 'replay' ? OPTION_LOW_REPLAY_SHARD_FILES : OPTION_LOW_SHARD_FILES
    const entries = packMemory
      ? lastShardEntries
      : names.map((name) => {
          const p = `${outDir}/${lastShardName}/${name}`
          if (!existsSync(p)) {
            throw new Error(
              `[export-option-low-rollout] --pack: missing ${name} under ${outDir}/${lastShardName} ` +
                `(corpus_fmt=${corpusFmt})`,
            )
          }
          return { name, data: readFileSync(p) }
        })
    if (packMemory) {
      const have = new Set(entries.map((e) => e.name))
      const missing = names.filter((n) => !have.has(n))
      const extra = entries.filter((e) => !names.includes(e.name)).map((e) => e.name)
      if (missing.length || extra.length) {
        throw new Error(
          `[export-option-low-rollout] --pack-memory entries mismatch ` +
            `(missing=${missing.join(',') || '-'} extra=${extra.join(',') || '-'})`,
        )
      }
    }
    const packManifest = {
      ...lastShardManifest,
      mode: 'rollout',
      elapsedSec: serviceElapsedSec(t0, argv),
    }
    const pack = buildPack(packManifest, entries)
    if (packMemory) {
      const raw = entries.reduce((sum, e) => sum + e.data.length, 0)
      const rss = process.memoryUsage().rss / 1048576
      console.log(
        `[pack-memory] entries=${entries.length} raw=${(raw / 1048576).toFixed(1)}MB ` +
          `pack=${(pack.length / 1048576).toFixed(1)}MB rss=${rss.toFixed(1)}MB`,
      )
    }
    writeFileSync(packPath, pack)
  }
}

if (import.meta.main) {
  // 长驻池（P6）：池 worker 按每行 mode token 调 main；`--serve` 走统一 serve-loop。
  if (process.argv.includes('--serve')) runServe(main)
  else main(process.argv.slice(2))
}
