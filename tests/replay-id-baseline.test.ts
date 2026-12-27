import { describe, it, expect } from 'bun:test'
import { World } from '../src/game/World'
import { Simulation } from '../src/game/Simulation'
import { GodAIInput, DEFAULT_GOD_AI_PARAMS } from '../src/ai/GodAIInput'
import { DIFFICULTIES } from '../src/config/difficulty'
import { RULES, DEFAULT_RULES } from '../src/config/rules'
import { STAGES } from '../src/config/stages'
import { RNG } from '../src/utils/RNG'
import { TICK_MS } from '../src/constants'
import { InputRecorder, type RecorderResult } from '../src/replay/InputRecorder'
import { PlaybackController } from '../src/replay/PlaybackController'
import { serializeReplayFile, parseReplayFile } from '../src/replay/file'
import { genId, peekNextId, withFrozenIdCounterForDiagnostics } from '../src/game/ids'
import type { Replay } from '../src/replay/types'

// ================================================================
// 跨会话实体 id 一致性：ReplayMetadata.idCounterAtStart
//
// 背景（2026-12-26，reports/replays/hard-s28-base-l3-t19-seed43895747.replay）：
// 同一局在「录制时的长会话」里敌车是 #2146/#2113，在新进程回放却是 #47/#14
// ——genId() 是进程级单调计数器，长会话里被历史对局推高，回放进程从低位重启，
// 于是同一tick序列的每次生成都拿到更小的 id。修法：录制开始时把计数器值写进
// metadata，回放开始时用 reserveNextId 把计数器抬回该值（单调、只升不降），
// 从而逐拍复现录制会话的 id 序列。
//
// 下面用 `withFrozenIdCounterForDiagnostics` 模拟「另一个会话」——它退出时把
// 计数器还原到进入前的低位，等价于换新进程。
// ================================================================

const SEED = 1234567
const BURN = 2099 // 模拟长会话漂移量（与目标文件实证的 +2099 一致）
const TICKS = 400

function buildWorld(seed: number) {
  const world = new World()
  world.rng.reseed(seed)
  world.difficultyKey = 'classic'
  world.difficulty = DIFFICULTIES['classic']
  world.rules = RULES['classic'] ?? DEFAULT_RULES
  const godRng = new RNG((seed ^ 0x9e3779b9) >>> 0)
  const input = new GodAIInput(world, DEFAULT_GOD_AI_PARAMS, godRng)
  const sim = new Simulation(world, input)
  world.loadStageData(STAGES[0], 0)
  input.reset()
  return { world, sim, input }
}

/** 每拍存活敌车 id（升序）——逐拍身份指纹。 */
function enemyIds(world: World): number[] {
  return world.tanks
    .filter((t) => t.alive && t.allegiance === 'enemy')
    .map((t) => t.id)
    .sort((a, b) => a - b)
}

/** 在「漂移会话」里录制：先烧掉 BURN 个 id，再 startNew，逐拍记录。 */
function recordDriftedSession() {
  return withFrozenIdCounterForDiagnostics(() => {
    const { world, sim, input } = buildWorld(SEED)
    for (let i = 0; i < BURN; i++) genId()
    const baseAfterBurn = peekNextId()

    const recorder = new InputRecorder()
    recorder.startNew(world)

    const seen: number[][] = []
    let t = 0
    while (t < TICKS && world.state === 'playing') {
      sim.tick()
      recorder.recordFrame(input)
      input.endFrame()
      world.consumeEvents()
      seen.push(enemyIds(world))
      t++
    }
    const result = recorder.finalize()!
    return { result, seen, baseAfterBurn }
  })
}

/** 序列化+解析（全文件管线）。 */
function roundtrip(result: RecorderResult, idCounterAtStart?: number): Replay {
  const text = serializeReplayFile({
    source: 'sim',
    seed: SEED,
    initialSnapshot: result.snapshot,
    frames: result.frames,
    totalTicks: result.tickCount,
    metadata: {
      stage: 0,
      stageName: STAGES[0].name,
      difficulty: 'classic',
      lives: 3,
      playerLevel: 0,
      score: 0,
      killCount: 0,
      enemiesTotal: 20,
      playTimeMs: result.tickCount * TICK_MS,
      idCounterAtStart,
    },
  })
  const parsed = parseReplayFile(text)
  if ('error' in parsed) throw new Error(parsed.error)
  return parsed.replay
}

/** 用 PlaybackController 回放一遍，返回逐拍敌车 id（不冻结计数器）。 */
function runPlayback(replay: Replay): number[][] {
  const { world, sim } = buildWorld(replay.seed)
  const pb = new PlaybackController(replay)
  pb.start(world, sim)
  const seen: number[][] = []
  let t = 0
  while (t < TICKS && !pb.isEnded) {
    pb.update(TICK_MS) // 恰一个 tick/次（accumulator 与 TICK_MS 同值）
    world.consumeEvents()
    seen.push(enemyIds(world))
    t++
  }
  return seen
}

/** 在「新会话」（计数器低位）里回放——冻结块退出后计数器复原。 */
function playInFreshSession(replay: Replay): number[][] {
  return withFrozenIdCounterForDiagnostics(() => runPlayback(replay))
}

describe('replay idCounterAtStart', () => {
  it('recorder captures the genId counter at recording start', () => {
    const { result, baseAfterBurn } = recordDriftedSession()
    expect(result.idCounterAtStart).toBe(baseAfterBurn)
    // 烧掉 2099 后录制开始：第一个生成的实体应拿烧后值，证明基线≠新进程低位。
    expect(result.idCounterAtStart).toBeGreaterThan(BURN)
  })

  it('serialize→parse preserves the baseline into metadata', () => {
    const { result } = recordDriftedSession()
    const replay = roundtrip(result, result.idCounterAtStart)
    expect(replay.metadata.idCounterAtStart).toBe(result.idCounterAtStart)
  })

  it('fresh-session playback reproduces the recorded session ids tick-by-tick', () => {
    const { result, seen } = recordDriftedSession()
    const replay = roundtrip(result, result.idCounterAtStart)
    const played = playInFreshSession(replay)
    expect(played.length).toBe(seen.length)
    for (let i = 0; i < seen.length; i++) {
      expect(played[i]).toEqual(seen[i])
    }
    // 具体锚点：存在大 id（≈烧后基线），不是新进程的个位数。
    const flat = played.flat()
    expect(Math.max(...flat)).toBeGreaterThan(BURN)
  })

  it('thumbnail keyframe pass does not shift the id sequence (frozen derived pass)', () => {
    // 生产路径：startPlayback 在 start() 之后立刻 buildThumbnailKeyframes，
    // 它会完整重放一遍——若不加隔离，计数器被推向基线之后，正放 id 全漂移。
    const { result, seen } = recordDriftedSession()
    const replay = roundtrip(result, result.idCounterAtStart)
    withFrozenIdCounterForDiagnostics(() => {
      const { world, sim } = buildWorld(replay.seed)
      const pb = new PlaybackController(replay)
      pb.start(world, sim)
      pb.buildKeyframes(
        world,
        sim,
        () => {},
        () => ({}) as unknown as ImageData,
        undefined,
      )
      const played: number[][] = []
      let t = 0
      while (t < TICKS && !pb.isEnded) {
        pb.update(TICK_MS)
        world.consumeEvents()
        played.push(enemyIds(world))
        t++
      }
      expect(played).toEqual(seen)
    })
  })

  it('repeated viewings after external drift stay identical (pure per-replay ids)', () => {
    // 用户要求：每次播放都按「纯净播放」处理——即便会话计数器已被其它对局
    // 推高，再看同一个回放也必须拿到同一套 id（修复前只会单调上涨）。
    const { result } = recordDriftedSession()
    const replay = roundtrip(result, result.idCounterAtStart)

    const first = playInFreshSession(replay)
    // 模拟长会话漂移：把计数器推高后再看一遍（整个块退出后计数器复原，
    // 不污染后续用例）。
    const second = withFrozenIdCounterForDiagnostics(() => {
      for (let i = 0; i < 5000; i++) genId()
      return runPlayback(replay)
    })
    expect(second).toEqual(first)
  })

  it('legacy files (no baseline) also stay pure across viewings', () => {
    const { result, seen } = recordDriftedSession()
    const replay = roundtrip(result, undefined)

    const first = playInFreshSession(replay)
    const second = withFrozenIdCounterForDiagnostics(() => {
      for (let i = 0; i < 3000; i++) genId()
      return runPlayback(replay)
    })
    // 纯净 = 每次都从快照水位重启；旧文件没有可复现的原始基线，
    // 但仍不得随会话漂移累积。
    expect(second).toEqual(first)
    expect(first).not.toEqual(seen)
  })

  it('backward scrub then replaying forward re-converges to the virgin-timeline ids', () => {
    const { result, seen } = recordDriftedSession()
    const replay = roundtrip(result, result.idCounterAtStart)

    const scrubbed = withFrozenIdCounterForDiagnostics(() => {
      const { world, sim } = buildWorld(replay.seed)
      const pb = new PlaybackController(replay)
      pb.start(world, sim)
      const seenScrubs: number[][] = []
      const tick = () => {
        pb.update(TICK_MS)
        world.consumeEvents()
        seenScrubs.push(enemyIds(world))
      }
      for (let i = 0; i < 200; i++) tick()
      pb.togglePause()
      pb.stepTicks(world, sim, -60) // 200 → 140（检查点 120 快进）
      pb.togglePause()
      for (let i = 0; i < TICKS - 140; i++) tick()
      return seenScrubs
    })

    // 采样布局：0..199 正放；随后 200 起是 140..399（后退 60 后再走到 400）。
    expect(scrubbed.length).toBe(460)
    for (let i = 0; i < 200; i++) {
      expect(scrubbed[i]).toEqual(seen[i])
    }
    for (let f = 140; f < TICKS; f++) {
      expect(scrubbed[f - 140 + 200]).toEqual(seen[f])
    }
  })

  it('without the baseline (legacy files) playback keeps low ids — no regression', () => {
    const { result, seen } = recordDriftedSession()
    // 不传字段 ⇒ 旧文件语义。
    const replay = roundtrip(result, undefined)
    expect(replay.metadata.idCounterAtStart).toBeUndefined()
    const played = playInFreshSession(replay)
    expect(played.length).toBe(seen.length)
    expect(played[0]).not.toEqual(seen[0])
    const flat = played.flat()
    expect(Math.max(...flat)).toBeLessThan(BURN)
  })
})
