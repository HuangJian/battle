import { seedWorld } from './helpers'
import { describe, it, expect } from 'bun:test'
import { Simulation } from '../src/game/Simulation'
import { Input } from '../src/game/Input'
import { RuleAIInput } from '../src/ai/RuleAIInput'
import type { Tank } from '../src/types'

/**
 * RuleAIInput —— 游戏模式（躺赢 P2 / 督战双玩家 / 天降神兵守卫）共用的代驾输入。
 * 这里钉住它的三条契约：
 *   1. 缺省控制 `world.player`；给解析器就控制那辆坦克（P2/守卫）。
 *   2. 零 RNG、逐拍确定（同 seed 双跑一致）。
 *   3. 非玩家坦克：不许按超道具、不追地上道具（捡取只对玩家生效）。
 */

function arena(seed: number): ReturnType<typeof seedWorld> {
  const world = seedWorld(seed)
  world.startGame('classic', 'modern', 0)
  for (let r = 0; r < 26; r++) {
    for (let c = 0; c < 26; c++) world.tileMap.grid[r][c] = 'empty'
  }
  for (const r of [24, 25]) {
    for (const c of [12, 13]) world.tileMap.grid[r][c] = 'base'
  }
  world.spawnQueue = []
  return world
}

function park(world: ReturnType<typeof arena>, x: number, y: number): void {
  const p = world.player!
  p.x = x
  p.y = y
  p.spawnTimer = 0
  p.moving = false
}

function enemyAt(world: ReturnType<typeof arena>, x: number, y: number, hp = 1): Tank {
  const t = world.createTank('basic', x, y, 'down')
  t.spawnTimer = 0
  t.hp = hp
  if (t.aiState) {
    t.aiState.level = 'rookie'
    t.aiState.isCommander = false
  }
  world.tanks.push(t)
  return t
}

describe('RuleAIInput — controlledTank 抽象', () => {
  it('缺省驾驶 player1（躺赢/督战的默认口径）', () => {
    const world = arena(91)
    park(world, 96, 160)
    enemyAt(world, 224, 48)
    const ai = new RuleAIInput(world)
    const sim = new Simulation(world, ai)

    for (let i = 0; i < 120; i++) sim.tick()

    expect(ai.ctl.selfTank()).toBe(world.player)
    // 有敌车目标 ⇒ 执行器在动（推进 / 转场），不是插着不动。
    expect(world.player!.x !== 96 || world.player!.y !== 160).toBe(true)
  })

  it('controlledTank = player2（躺赢模式 / 督战双玩家）驾驶 P2', () => {
    const world = arena(92)
    park(world, 96, 320)
    world.enablePlayer2()
    const p2 = world.player2!
    p2.x = 96
    p2.y = 160
    p2.spawnTimer = 0
    const enemy = enemyAt(world, 224, 48)
    const ai = new RuleAIInput(world, undefined, (w) => w.player2)
    const sim = new Simulation(world, new Input())
    sim.input2 = ai

    for (let i = 0; i < 120; i++) sim.tick()

    expect(ai.ctl.selfTank()).toBe(p2)
    // P2 在动（或站定开火），不是插着不动。
    expect(p2.x !== 96 || p2.y !== 160 || !enemy.alive).toBe(true)
  })

  it('非玩家坦克：superItems 关、道具目标被抑制（守卫口径）', () => {
    const world = arena(93)
    park(world, 96, 320)
    const g = world.createTank('basic', 96, 160, 'up')
    g.allegiance = 'ally'
    g.isPlayer = false
    g.spawnTimer = 0
    world.allies.push(g)
    world.addPowerUp({
      id: 7,
      type: 'freeze',
      x: 96,
      y: 112,
      w: 16,
      h: 16,
      alive: true,
      blinkTimer: 0,
      lifeTimer: 0,
    })
    const enemy = enemyAt(world, 224, 48, 999)

    const ai = new RuleAIInput(world, undefined, (w) => w.allies.find((a) => a.id === g.id) ?? null)
    ai.getMoveDirection()

    expect(ai.ctl.superItems).toBe(false)
    expect(ai.ctl.goals.some((goal) => goal.type === 3)).toBe(false)
    expect(enemy.alive).toBe(true)
  })
})

describe('RuleAIInput — 确定性', () => {
  it('同 seed 双跑逐帧一致（零 RNG）', () => {
    const run = (): { x: number; y: number; enemyAlive: boolean } => {
      const world = arena(94)
      park(world, 96, 160)
      const enemy = enemyAt(world, 224, 48)
      const ai = new RuleAIInput(world)
      const sim = new Simulation(world, ai)
      for (let i = 0; i < 200; i++) sim.tick()
      return { x: world.player!.x, y: world.player!.y, enemyAlive: enemy.alive }
    }
    expect(run()).toEqual(run())
  })
})
