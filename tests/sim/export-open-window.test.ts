import { describe, it, expect, beforeAll, afterAll } from 'bun:test'
import { readFileSync, rmSync, mkdtempSync, readdirSync, existsSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { shouldKeepDecision } from '../../tools/sim/export-replay-labels'
import { World } from '../../src/game/World'
import { Simulation } from '../../src/game/Simulation'
import { InputRecorder } from '../../src/replay/InputRecorder'
import { serializeReplayFile } from '../../src/replay/file'
import { REPLAY_HASH_INTERVAL } from '../../src/replay/config'
import type { InputLike } from '../../src/game/Input'
import type { Direction } from '../../src/constants'
import type { InputFrame } from '../../src/replay/types'

/** §55 Opening-BC：tick 窗＋tick0 剔除（`export-replay-labels --tick-max/--drop-tick0`）。 */

describe('shouldKeepDecision', () => {
  it('缺省全量：任何 tick 都保留', () => {
    expect(shouldKeepDecision(0, Infinity, false)).toBe(true)
    expect(shouldKeepDecision(599, Infinity, false)).toBe(true)
    expect(shouldKeepDecision(99999, Infinity, false)).toBe(true)
  })
  it('tick 窗：tick < max 保留，边界精确', () => {
    expect(shouldKeepDecision(599, 600, false)).toBe(true)
    expect(shouldKeepDecision(600, 600, false)).toBe(false)
    expect(shouldKeepDecision(601, 600, false)).toBe(false)
  })
  it('dropTick0 只剔 tick==0 那一拍', () => {
    expect(shouldKeepDecision(0, 600, true)).toBe(false)
    expect(shouldKeepDecision(0, Infinity, true)).toBe(false)
    expect(shouldKeepDecision(10, 600, true)).toBe(true)
  })
})

/** 生成一条当前引擎下自洽的小 replay（含 tickHash），集成测试不依赖未入库的 replays/。 */
class IdleInput implements InputLike {
  private readonly frame: InputFrame = {
    direction: null,
    firing: false,
    guard: false,
    frenzy: false,
  }
  getMoveDirection(): Direction | null {
    return this.frame.direction
  }
  isFiring(): boolean {
    return this.frame.firing
  }
  wasItemPressed(kind: 'guard' | 'frenzy'): boolean {
    return kind === 'guard' ? this.frame.guard : this.frame.frenzy
  }
  endFrame(): void {}
  reset(): void {}
}

function makeFixtureReplay(): string {
  const ticks = 120
  const world = new World()
  world.seed = 4242
  world.rng.reseed(world.seed)
  world.startGame('hard', world.themeKey, 0)
  const input = new IdleInput()
  const sim = new Simulation(world, input)
  const recorder = new InputRecorder()
  recorder.startNew(world)
  for (let t = 0; t < ticks; t++) {
    sim.tick()
    recorder.recordFrame(input)
  }
  const rec = recorder.finalize()
  if (!rec) throw new Error('fixture recording empty')
  return serializeReplayFile({
    source: 'sim',
    seed: world.seed,
    sim: {
      seed: world.seed,
      difficulty: world.difficultyKey,
      stageIndex: world.stageIndex,
      stageName: 'STAGE 1',
      outcome: 'died',
      status: 'died',
      maxTicks: ticks,
    },
    initialSnapshot: rec.snapshot,
    frames: rec.frames,
    totalTicks: rec.tickCount,
    metadata: {
      stage: world.stageIndex,
      stageName: 'STAGE 1',
      difficulty: world.difficultyKey,
      lives: world.lives,
      playerLevel: world.playerLevel,
      score: world.score,
      killCount: world.killCount,
      enemiesTotal: world.enemiesSpawned,
      playTimeMs: world.playTimeMs,
    },
    tickHashes: rec.tickHashes,
    hashInterval: REPLAY_HASH_INTERVAL,
  })
}

describe('export CLI（集成：自生成 fixture replay）', () => {
  const tmpRoots: string[] = []
  let fixtureDir = ''
  beforeAll(() => {
    fixtureDir = mkdtempSync(join(tmpdir(), 'openwin-fixture-'))
    tmpRoots.push(fixtureDir)
    writeFileSync(join(fixtureDir, 'fixture.replay'), makeFixtureReplay())
  })
  afterAll(() => {
    for (const d of tmpRoots) rmSync(d, { recursive: true, force: true })
  })

  function readManifests(dir: string): Record<string, unknown>[] {
    const out: Record<string, unknown>[] = []
    for (const e of readdirSync(dir, { withFileTypes: true })) {
      if (!e.isDirectory()) continue
      const mp = join(dir, e.name, 'manifest.json')
      if (existsSync(mp)) out.push(JSON.parse(readFileSync(mp, 'utf8')))
    }
    return out
  }

  it('开窗跑通：manifest 记窗口，保真不跳过 fixture 局', () => {
    const dir = mkdtempSync(join(tmpdir(), 'openwin-'))
    tmpRoots.push(dir)
    const p = Bun.spawnSync(
      [
        'bun',
        'tools/sim/export-replay-labels.ts',
        '--replays',
        fixtureDir,
        '--min-kills',
        '0',
        '--out',
        dir,
        '--tick-max',
        '600',
        '--drop-tick0',
      ],
      { cwd: process.cwd(), stdout: 'pipe', stderr: 'pipe' },
    )
    expect(p.exitCode).toBe(0)
    const ms = readManifests(dir)
    expect(ms.length).toBeGreaterThan(0)
    for (const m of ms as { tickWindow: unknown; nSamples: number }[]) {
      expect(m.tickWindow).toEqual({ max: 600, dropTick0: true })
      expect(m.nSamples).toBeGreaterThan(0)
    }
  })

  it('默认全量：manifest 无 tickWindow 键（与改前字节兼容）', () => {
    const dir = mkdtempSync(join(tmpdir(), 'openwin-'))
    tmpRoots.push(dir)
    const p = Bun.spawnSync(
      [
        'bun',
        'tools/sim/export-replay-labels.ts',
        '--replays',
        fixtureDir,
        '--min-kills',
        '0',
        '--out',
        dir,
      ],
      { cwd: process.cwd(), stdout: 'pipe', stderr: 'pipe' },
    )
    expect(p.exitCode).toBe(0)
    const ms = readManifests(dir)
    expect(ms.length).toBeGreaterThan(0)
    for (const m of ms) expect('tickWindow' in m).toBe(false)
  })
})
