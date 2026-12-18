/**
 * g87-t2000-rule-takeoff 回归（2026-12-18 用户口径）：
 * 开火前按目标敌车朝向/速度 + 我方炮弹速度计算能否命中；可能会被目标闪避时，
 * 若炮弹继续前进会击中基地/环墙，则严禁开火。
 */
import { describe, expect, it } from 'bun:test'
import { GRID } from '../../src/constants'
import type { StageData } from '../../src/types'
import type { World } from '../../src/game/World'
import { Simulation } from '../../src/game/Simulation'
import { clearArena, placeEnemy, seedWorld } from '../helpers'
import { GoalController, GOAL_HUNT } from '../../src/ai/rule'
import { centerCell } from '../../src/ai/rule/grid'
import { matchKeyOf } from '../../src/ai/rule/goal-set'

function arena(): StageData {
  const tiles: string[] = []
  for (let r = 0; r < GRID; r++) tiles.push('.'.repeat(GRID))
  return { id: 9987, name: 'g87 fixes arena', tiles, enemies: ['basic'] }
}

/** g87 k=1044 几何：玩家 (185,272) 面前敌车 (200.9,352) 向右 0.9px/拍；向下弹道直通基地。 */
function makeCase(shiftX = 0): {
  world: World
  ctl: GoalController
  enemy: ReturnType<typeof placeEnemy>
} {
  const world = seedWorld(87)
  world.state = 'playing'
  world.loadStageData(arena(), 0)
  clearArena(world)
  world.spawnQueue = []
  world.tanks = []
  world.enemiesSpawned = 0
  world.enemiesTotal = 1
  world.enemiesRemaining = 1
  const p = world.player!
  p.spawnTimer = 0
  p.shieldTimer = 0
  p.x = 185 + shiftX
  p.y = 272
  p.dir = 'right'
  p.prevMoveDir = 'right'
  p.lastTurnMs = -100_000
  p.lastFire = -100_000
  p.nextFireInterval = 400
  const enemy = placeEnemy(world, 13, 23, 'basic', 'right')
  enemy.x = 200.9 + shiftX
  enemy.y = 352
  enemy.vx = 0.9
  enemy.vy = 0
  enemy.speed = 0.9
  enemy.moving = true
  enemy.dir = 'right'
  enemy.spawnTimer = 0
  const c = centerCell(enemy)
  const ctl = new GoalController(world, {
    replanEvery: 30,
    huntAnyTarget: true,
    huntStanceStick: true,
    huntNearStance: true,
    huntSoloTune: true,
    shootMinScore: 0.05,
    threatStep: true,
    fireRoute: true,
    turnFire: true,
    turnDefer: true,
  })
  ctl.setGoals([
    {
      type: GOAL_HUNT,
      targetKind: 2,
      slot: 1,
      defend: true,
      trackId: enemy.id,
      cell: Math.min(24, c.col) + 25 * Math.min(24, c.row),
      matchKey: matchKeyOf(undefined, false, c.col, c.row),
    },
  ])
  return { world, ctl, enemy }
}

function stepN(world: World, ctl: GoalController, n: number): void {
  const sim = new Simulation(world, ctl)
  for (let i = 0; i < n; i++) {
    sim.tick()
    ctl.endFrame()
  }
}

describe('g87 replay fixes', () => {
  it('会闪避的目标 + 炮弹继续向下会击中基地 ⇒ 严禁开火', () => {
    const { world, ctl } = makeCase(0)
    stepN(world, ctl, 3)
    const playerBullets = world.bullets.filter((b) => b.isPlayer && b.alive)
    expect(playerBullets.some((b) => b.dir === 'down')).toBe(false)
  })

  it('仅用朝向/速度（vx=vy=0 且 moving）也识别为可闪避 ⇒ 同样禁火', () => {
    const { world, ctl, enemy } = makeCase(0)
    enemy.vx = 0
    enemy.vy = 0
    enemy.dir = 'right'
    enemy.speed = 0.9
    enemy.moving = true
    stepN(world, ctl, 3)
    expect(world.bullets.some((b) => b.isPlayer && b.alive && b.dir === 'down')).toBe(false)
  })

  it('弹道不经过基地/环墙 ⇒ 仍允许按静止解开火', () => {
    const { world, ctl } = makeCase(-64)
    stepN(world, ctl, 3)
    expect(world.bullets.some((b) => b.isPlayer && b.alive && b.dir === 'down')).toBe(true)
  })
})
