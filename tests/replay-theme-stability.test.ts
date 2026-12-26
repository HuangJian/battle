import { describe, it, expect } from 'bun:test'
import { World } from '../src/game/World'
import { Simulation } from '../src/game/Simulation'
import { GodAIInput, DEFAULT_GOD_AI_PARAMS } from '../src/ai/GodAIInput'
import { DIFFICULTIES } from '../src/config/difficulty'
import { RULES, DEFAULT_RULES } from '../src/config/rules'
import { STAGES } from '../src/config/stages'
import { RNG } from '../src/utils/RNG'
import { TICK_MS } from '../src/constants'
import { InputRecorder } from '../src/replay/InputRecorder'
import { PlaybackController } from '../src/replay/PlaybackController'
import { serializeReplayFile, parseReplayFile } from '../src/replay/file'

// ================================================================
// 回放观看的主题稳定性：theme 是 presentation-only（probe/setup.ts 注释），
// 录制时的主题只是那份世界快照的附带描述，不应在播放/拖动/← 回退时覆盖
// 观看者当前选择的主题。用户报告：拖拽进度条或按 ←/→ 调整 replay 进度后，
// 主题被改回 Modern Retro（工具链导出的回放快照普遍是 modern）。
//
// 难度必须继续跟随快照——它影响规则与计分，是确定性的一部分。
// ================================================================

const SEED = 424242
const VIEWER_THEME = 'dusk' // 观看者会话主题（≠ 录制主题）
const RECORDED_THEME = 'glacial'

function buildWorld(seed: number, themeKey: string, difficultyKey: string) {
  const world = new World()
  world.rng.reseed(seed)
  world.difficultyKey = difficultyKey
  world.difficulty = DIFFICULTIES[difficultyKey]
  world.rules = RULES[difficultyKey] ?? DEFAULT_RULES
  world.loadStageData(STAGES[0], 0)
  world.selectTheme(themeKey)
  const godRng = new RNG((seed ^ 0x9e3779b9) >>> 0)
  const input = new GodAIInput(world, DEFAULT_GOD_AI_PARAMS, godRng)
  const sim = new Simulation(world, input)
  input.reset()
  return { world, sim, input }
}

/** 以 RECORDED_THEME 录制 600 tick，序列化成 .replay 并解析（全管线）。 */
function makeReplay() {
  const { world, sim, input } = buildWorld(SEED, RECORDED_THEME, 'hard')
  const recorder = new InputRecorder()
  recorder.startNew(world)
  for (let i = 0; i < 600 && world.state === 'playing'; i++) {
    sim.tick()
    recorder.recordFrame(input)
    input.endFrame()
    world.consumeEvents()
  }
  const result = recorder.finalize()!
  const text = serializeReplayFile({
    source: 'browser',
    seed: SEED,
    initialSnapshot: result.snapshot,
    frames: result.frames,
    totalTicks: result.tickCount,
    metadata: {
      stage: 0,
      stageName: STAGES[0].name,
      difficulty: 'hard',
      lives: 3,
      playerLevel: 0,
      score: 0,
      killCount: 0,
      enemiesTotal: 20,
      playTimeMs: result.tickCount * TICK_MS,
    },
  })
  const parsed = parseReplayFile(text)
  if ('error' in parsed) throw new Error(parsed.error)
  return parsed.replay
}

function playWithViewerTheme(replay: ReturnType<typeof makeReplay>) {
  const { world, sim } = buildWorld(replay.seed, VIEWER_THEME, 'classic')
  const pb = new PlaybackController(replay)
  pb.start(world, sim)
  return { world, sim, pb }
}

describe("replay playback keeps the viewer's theme", () => {
  it('snapshot carries the recorded theme (precondition)', () => {
    const replay = makeReplay()
    expect(replay.initialSnapshot.themeKey).toBe(RECORDED_THEME)
  })

  it("start does NOT adopt the recording's theme; difficulty DOES come from the snapshot", () => {
    const replay = makeReplay()
    const { world } = playWithViewerTheme(replay)
    expect(world.themeKey).toBe(VIEWER_THEME)
    expect(world.difficultyKey).toBe('hard')
  })

  it('drag-seek (progress bar) keeps the viewer theme', () => {
    const replay = makeReplay()
    const { world, sim, pb } = playWithViewerTheme(replay)
    for (let i = 0; i < 100; i++) pb.update(TICK_MS)
    pb.seekTo(world, sim, 0.5)
    expect(world.themeKey).toBe(VIEWER_THEME)
    expect(world.difficultyKey).toBe('hard')
  })

  it('← frame-step (backward restore) keeps the viewer theme', () => {
    const replay = makeReplay()
    const { world, sim, pb } = playWithViewerTheme(replay)
    for (let i = 0; i < 200; i++) pb.update(TICK_MS)
    pb.togglePause() // 步进只在暂停态生效（与用户先暂停再按 ← 一致）
    pb.stepTicks(world, sim, -15)
    expect(world.frame).toBe(185)
    expect(world.themeKey).toBe(VIEWER_THEME)
  })

  it('a theme picked during playback survives a later scrub', () => {
    // Alt+T（观看中切主题）后再拖动进度：应保留观看者刚选的主题。
    const replay = makeReplay()
    const { world, sim, pb } = playWithViewerTheme(replay)
    for (let i = 0; i < 120; i++) pb.update(TICK_MS)
    world.selectTheme(RECORDED_THEME) // 模拟观看中 Alt+T 切到录制主题
    pb.seekTo(world, sim, 0.3)
    expect(world.themeKey).toBe(RECORDED_THEME)
  })
})
