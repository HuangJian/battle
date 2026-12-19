/**
 * decisions-bonus-window-replay.test.ts — DECISIONS.md §86/§87 的「当前代码行为」回归钉。
 *
 *   · §86：快照必须保留 BONUS TIME 窗口——中点 save/restore 后窗口态保持、
 *     剩余时间不回满，且不得重开 BONUS TIME（不重弹横幅）。
 *   · §87：replay 经共享序列化器（cloneWorld/serializeReplayFile → restoreWorld）
 *     继承 §86——窗口内回放逐拍与未中断局一致。
 *
 * 口径纪律：只断言**当前代码真实行为**；确定性夹具，无 Math.random。
 */
import { describe, expect, it } from 'bun:test'
import { TICK_MS, POWERUP_PICKUP_WINDOW_MS } from '../src/constants'
import { DIFFICULTIES } from '../src/config/difficulty'
import { RULES } from '../src/config/rules'
import { STAGES } from '../src/config/stages'
import { World } from '../src/game/World'
import { Simulation } from '../src/game/Simulation'
import type { InputLike } from '../src/game/Input'
import { cloneWorld, restoreWorld } from '../src/snapshot/WorldSerializer'
import { InputRecorder } from '../src/replay/InputRecorder'
import { ReplayInput } from '../src/replay/ReplayInput'
import { parseReplayFile, serializeReplayFile } from '../src/replay/file'
import { clearArena, makePowerUp, positionPlayer, seedWorld } from './helpers'

const IDLE: InputLike = {
  getMoveDirection: () => null,
  isFiring: () => false,
  wasItemPressed: () => false,
  endFrame: () => {},
  reset: () => {},
}

/** 已清空敌人、留有活道具的关：下一拍 checkStageClear 会开 BONUS TIME。 */
function clearedWorldWithLoot(seed = 99): World {
  const world = seedWorld(seed)
  world.difficultyKey = 'classic'
  world.difficulty = DIFFICULTIES['classic']
  world.rules = RULES['classic']
  world.state = 'playing'
  world.loadStageData(STAGES[0], 0)
  clearArena(world)
  world.tileMap.rebuildBaseCache()
  world.spawnQueue = []
  world.tanks = []
  world.enemiesSpawned = 0
  world.enemiesTotal = 1
  world.enemiesRemaining = 0
  world.baseHp = 120
  world.lives = 99
  positionPlayer(world, 2, 20, 'up')
  world.addPowerUp(makePowerUp(20, 20, 'star'))
  return world
}

const bonusPopups = (world: World): number =>
  world.popups.filter((p) => p.text === 'BONUS TIME!').length

describe('§86 快照必须保留 BONUS TIME 窗口', () => {
  it('中点 save/restore：窗口态保持、剩余时间不回满、不重开 BONUS TIME', () => {
    const world = clearedWorldWithLoot()
    const sim = new Simulation(world, IDLE)

    let opened = false
    for (let i = 0; i < 30 && !opened; i++) {
      sim.tick()
      opened = world.pickupWindowEntered
    }
    expect(opened).toBe(true)
    expect(bonusPopups(world)).toBe(1) // 开窗口时弹过一次 BONUS TIME

    // 让窗口真的走掉一段时间，再在「窗口中点」存快照。
    for (let i = 0; i < 20; i++) sim.tick()
    const savedTimer = world.pickupWindowTimer
    expect(savedTimer).toBeGreaterThan(0)
    expect(savedTimer).toBeLessThan(POWERUP_PICKUP_WINDOW_MS)

    const snap = cloneWorld(world)
    // 存盘后继续跑 5 拍（状态漂移），再 restore 回中点。
    for (let i = 0; i < 5; i++) sim.tick()
    restoreWorld(world, snap)

    expect(world.pickupWindowEntered).toBe(true)
    expect(world.pickupWindowTimer).toBe(savedTimer) // 不是 10s 回满

    for (let i = 0; i < 10; i++) sim.tick()
    expect(world.pickupWindowTimer).toBeGreaterThan(0)
    expect(Math.abs(world.pickupWindowTimer - (savedTimer - 10 * TICK_MS))).toBeLessThan(1e-6)
    // 关键：restore 只恢复世界态，表现层 popup 被清空；若窗口态丢了，这 10 拍里
    // checkStageClear 会重开 10s 并重弹 BONUS TIME。没有重弹 = 窗口态保持。
    expect(bonusPopups(world)).toBe(0)
  })
})

describe('§87 replay 经共享序列化器继承 §86', () => {
  it('窗口内回放逐拍与未中断局一致（entered + 剩余时间）', () => {
    const seed = 4242
    const TICKS = 40
    const stage = STAGES[0]
    const difficulty = 'classic'

    // --- 源局：一开始就处于窗口中点（3.5s / 10s），带活道具 ---
    const world = clearedWorldWithLoot(seed)
    world.pickupWindowEntered = true
    world.pickupWindowTimer = 3500
    const sim = new Simulation(world, IDLE)
    const recorder = new InputRecorder()
    recorder.startNew(world)

    const srcEntered: boolean[] = []
    const srcTimer: number[] = []
    for (let i = 0; i < TICKS; i++) {
      sim.tick()
      recorder.recordFrame(IDLE)
      world.consumeEvents()
      srcEntered.push(world.pickupWindowEntered)
      srcTimer.push(world.pickupWindowTimer)
    }
    const result = recorder.finalize()!
    expect(result.snapshot.pickupWindowEntered).toBe(true)
    expect(result.snapshot.pickupWindowTimer).toBe(3500)

    // --- 完整 replay 文件管线：序列化 → 解析 → restoreWorld ---
    const text = serializeReplayFile({
      source: 'sim',
      seed,
      sim: {
        seed,
        difficulty,
        stageIndex: 0,
        stageName: stage.name,
        outcome: 'stage_clear',
        status: 'clear',
        maxTicks: 36000,
      },
      initialSnapshot: result.snapshot,
      frames: result.frames,
      totalTicks: result.tickCount,
      metadata: {
        stage: 0,
        stageName: stage.name,
        difficulty,
        lives: 3,
        playerLevel: 0,
        score: 0,
        killCount: 0,
        enemiesTotal: 1,
        playTimeMs: 0,
      },
    })
    const parsed = parseReplayFile(text)
    if ('error' in parsed) throw new Error(`Parse failed: ${parsed.error}`)

    const replayWorld = new World()
    replayWorld.rng.reseed(seed)
    replayWorld.difficultyKey = difficulty
    replayWorld.difficulty = DIFFICULTIES[difficulty] ?? DIFFICULTIES['classic']
    replayWorld.rules = RULES[difficulty] ?? RULES['classic']
    replayWorld.loadStageData(stage, 0)
    restoreWorld(replayWorld, parsed.replay.initialSnapshot)
    const replayInput = new ReplayInput(parsed.replay.frames)
    const rsim = new Simulation(replayWorld, replayInput)

    const repEntered: boolean[] = []
    const repTimer: number[] = []
    for (let i = 0; i < TICKS; i++) {
      rsim.tick()
      replayInput.advance()
      replayWorld.consumeEvents()
      repEntered.push(replayWorld.pickupWindowEntered)
      repTimer.push(replayWorld.pickupWindowTimer)
    }

    // 逐拍一致：回放既没丢窗口（entered 恒 true），也没把剩余时间回满。
    expect(repEntered).toEqual(srcEntered)
    expect(repTimer).toEqual(srcTimer)
    expect(repTimer.every((t) => t > 0 && t < 3500)).toBe(true)
  })
})
