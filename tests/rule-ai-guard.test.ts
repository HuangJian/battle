import { seedWorld } from './helpers'
import { describe, it, expect } from 'bun:test'
import { World } from '../src/game/World'
import { Simulation } from '../src/game/Simulation'
import { Input } from '../src/game/Input'
import { RuleAIInput } from '../src/ai/RuleAIInput'
import { GodAIInput } from '../src/ai/GodAIInput'
import type { Tank } from '../src/types'

/**
 * 天降神兵 guard AI（用户口径 2026-12-22）：守卫改用 **Rule AI** 战斗。
 *
 *   1. 每个守卫一个 `RuleAIInput`，`controlledTank` 解析到该守卫（不是玩家）。
 *   2. Rule AI 零 RNG：同种子逐帧确定，原跑与回放一致。
 *   3. 守卫是非玩家坦克：不许按超道具（库存分 P1/P2 两池），也不追地上道具
 *      （捡取只对玩家生效，追了也是白跑）。
 */

/** Fresh, seeded World on stage 0 in 'playing' state, clean arena + base. */
function buildSeededWorld(seed: number): { world: World; sim: Simulation } {
  const world = seedWorld(seed)
  const sim = new Simulation(world, new Input())
  world.startGame('classic', 'modern', 0)
  for (let r = 0; r < 26; r++) {
    for (let c = 0; c < 26; c++) world.tileMap.grid[r][c] = 'empty'
  }
  for (const r of [24, 25]) {
    for (const c of [12, 13]) world.tileMap.grid[r][c] = 'base'
  }
  const p = world.player!
  p.x = 192
  p.y = 320
  p.spawnTimer = 0
  p.moving = false // parked — 没有交通干扰
  world.tanks = []
  world.allies = []
  return { world, sim }
}

/** Plant an allied guard (third faction), spawn-ready, no expiry. HP pinned high
 *  以便单独观察「守卫有没有开火击杀」，不受其它敌车流弹干扰。 */
function plantAlly(world: World, x: number, y: number, hp = 100000): Tank {
  const t = world.createTank('basic', x, y, 'up')
  t.allegiance = 'ally'
  t.isPlayer = false
  t.spawnTimer = 0
  t.hp = hp
  t.maxHp = Math.max(t.maxHp, hp)
  if (t.aiState) {
    t.aiState.level = 'rookie'
    t.aiState.isCommander = false
  }
  world.allies.push(t)
  return t
}

/** Plant an enemy tank (spawn-ready). `disarm` pins its fire interval so the
 *  守卫的击杀是「它自己开火」的可控读数，而不是先被对面打死。 */
function plantEnemy(world: World, x: number, y: number, hp = 1, disarm = false): Tank {
  const t = world.createTank('basic', x, y, 'down')
  t.spawnTimer = 0
  t.hp = hp
  if (disarm) t.nextFireInterval = 1e9
  if (t.aiState) {
    t.aiState.level = 'rookie'
    t.aiState.isCommander = false
  }
  world.tanks.push(t)
  return t
}

const updateGuards = (sim: Simulation): (() => void) =>
  sim.systems.enemies.updateGuards.bind(sim.systems.enemies)

describe('天降神兵 — guard uses the Rule AI (2026-12-22)', () => {
  it('owns a RuleAIInput bound to itself (not the player) and never presses super items', () => {
    const { world, sim } = buildSeededWorld(71)
    const g = plantAlly(world, 96, 160)

    updateGuards(sim)()

    const brain = sim.systems.enemies.guardAIById.get(g.id) as RuleAIInput | undefined
    expect(brain).toBeDefined()
    expect(brain).toBeInstanceOf(RuleAIInput)
    expect(brain!.ctl.selfTank()).toBe(g)
    // 超道具库存分 P1/P2 两池；守卫不是玩家，一律不许按。
    expect(brain!.ctl.superItems).toBe(false)
  })

  it('engages an aligned enemy with Rule AI fire (stand-and-shoot or HUNT)', () => {
    const { world, sim } = buildSeededWorld(72)
    plantAlly(world, 96, 160)
    const enemy = plantEnemy(world, 96, 48, 1, true)

    for (let i = 0; i < 180 && enemy.alive; i++) sim.tick()

    expect(enemy.alive).toBe(false)
    expect(world.state).toBe('playing')
  })

  it('hunts a non-aligned enemy (moves/fires by Rule AI, not God pipeline)', () => {
    const { world, sim } = buildSeededWorld(73)
    plantAlly(world, 96, 160)
    const enemy = plantEnemy(world, 224, 48, 1, true)

    for (let i = 0; i < 200 && enemy.alive; i++) sim.tick()

    expect(enemy.alive).toBe(false)
  })

  it('does NOT chase ground pickups (non-player tanks cannot collect)', () => {
    const { world, sim } = buildSeededWorld(74)
    const g = plantAlly(world, 96, 160)
    world.addPowerUp({
      id: 4242,
      type: 'freeze',
      x: 96,
      y: 112,
      w: 16,
      h: 16,
      alive: true,
      blinkTimer: 0,
      lifeTimer: 0,
    })
    // 一个远处的敌人让目标层有东西可打；如果守卫追道具，PICKUP 会出现在目标集里。
    plantEnemy(world, 224, 48, 999)

    updateGuards(sim)()
    const brain = sim.systems.enemies.guardAIById.get(g.id) as RuleAIInput | undefined
    expect(brain!.ctl.goals.some((goal) => goal.type === 3)).toBe(false)
  })
})

describe('天降神兵 — Rule AI determinism', () => {
  it('produces identical guard behavior across identical seeds', () => {
    const run = (): { gx: number; gy: number; alive: boolean; bullets: number } => {
      const { world, sim } = buildSeededWorld(75)
      const g = plantAlly(world, 96, 160)
      plantEnemy(world, 96, 48)
      for (let i = 0; i < 200; i++) sim.tick()
      return { gx: g.x, gy: g.y, alive: g.alive, bullets: world.bullets.length }
    }
    expect(run()).toEqual(run())
  })
})

describe('天降神兵 — 守卫大脑跟随玩家控制器（2026-12-23 用户口径）', () => {
  /** God 局：与 buildSeededWorld 同样的几何准备，但 Simulation 输入是 GodAIInput。 */
  function buildGodWorld(seed: number): { world: World; sim: Simulation } {
    const world = seedWorld(seed)
    const sim = new Simulation(world, new GodAIInput(world))
    world.startGame('classic', 'modern', 0)
    for (let r = 0; r < 26; r++) {
      for (let c = 0; c < 26; c++) world.tileMap.grid[r][c] = 'empty'
    }
    for (const r of [24, 25]) {
      for (const c of [12, 13]) world.tileMap.grid[r][c] = 'base'
    }
    const p = world.player!
    p.x = 192
    p.y = 320
    p.spawnTimer = 0
    p.moving = false
    world.tanks = []
    world.allies = []
    return { world, sim }
  }

  it('God AI 局：守卫由 GodAIInput 驾驶（isGuardAI=true），冻结签名不倒退', () => {
    const { world, sim } = buildGodWorld(76)
    const g = plantAlly(world, 96, 160)

    updateGuards(sim)()

    const brain = sim.systems.enemies.guardAIById.get(g.id)
    expect(brain).toBeInstanceOf(GodAIInput)
    expect((brain as GodAIInput).isGuardAI).toBe(true)
  })

  it('人类/缺省输入：守卫仍由 RuleAIInput 驾驶（缺省 = Rule AI）', () => {
    const { world, sim } = buildSeededWorld(77)
    const g = plantAlly(world, 96, 160)

    updateGuards(sim)()

    expect(sim.systems.enemies.guardAIById.get(g.id)).toBeInstanceOf(RuleAIInput)
  })
})
