/**
 * goal-turnfire.test.ts — 空间目标「转向开火」（用户 2026-12-10 口径）的契约测试。
 *
 * 钉三件事：
 *   ① 侧/背火线出现大概率命中的敌人 ⇒ 转头（`moveDir` 变成侧方向）并开火；
 *   ② 转头满转向冷却后会**转回原路径方向**继续走（不是停在侧方向）；
 *   ③ 没有机会 / 显式关掉时一次都不触发（不引入空转）。
 *
 * 夹具注意：`fireReady` 要求 `nextFireInterval > 0`，全新玩家拿不到就绪态
 * （真实快照里这永远已设置），所以夹具要显式给上。
 */
import { describe, expect, it } from 'bun:test'
import { World } from '../../src/game/World'
import { Simulation } from '../../src/game/Simulation'
import { clearArena, placeEnemy, seedWorld } from '../helpers'
import { CELL, GRID, type Direction } from '../../src/constants'
import type { StageData, TankKind } from '../../src/types'
import { GoalController, GOAL_PICKUP } from '../../src/nn/goal-controller'

function arena(): StageData {
  const tiles: string[] = []
  for (let r = 0; r < GRID; r++) tiles.push('.'.repeat(GRID))
  return { id: 9902, name: 'TF Arena', tiles, enemies: ['basic'] }
}

function makeWorld(seed = 11): World {
  const world = seedWorld(seed)
  world.state = 'playing'
  world.loadStageData(arena(), 0)
  clearArena(world)
  world.spawnQueue = []
  world.tanks = []
  world.enemiesSpawned = 0
  // 留一个敌人在账上，否则 enemiesTotal=0 会当场判 stageclear、控制器停机。
  world.enemiesTotal = 1
  world.enemiesRemaining = 1
  const p = world.player!
  p.spawnTimer = 0
  p.shieldTimer = 0
  p.x = 3 * CELL
  p.y = 20 * CELL
  p.dir = 'right'
  p.nextFireInterval = 400
  p.lastFire = -9999
  return world
}

interface Trace {
  dir: Direction | null
  fire: boolean
  col: number
}

function run(
  world: World,
  opts: { turnFire?: boolean } = {},
  ticks = 60,
): { trace: Trace[]; controller: GoalController } {
  const controller = new GoalController(world, opts)
  controller.setGoals([{ type: GOAL_PICKUP, targetKind: 1, cell: 20 * 25 + 15 }])
  const sim = new Simulation(world, controller)
  const trace: Trace[] = []
  for (let t = 0; t < ticks; t++) {
    sim.tick()
    controller.endFrame()
    trace.push({
      dir: controller.getMoveDirection(),
      fire: controller.isFiring(),
      col: Math.floor(world.player!.x / CELL),
    })
  }
  return { trace, controller }
}

describe('goal 转向开火（空间目标侧/背射击）', () => {
  it('侧面有大概率命中的敌人 ⇒ 转头开火，冷却后转回原路径方向', () => {
    const world = makeWorld()
    placeEnemy(world, 3, 18, 'basic' as TankKind, 'up')
    const { trace, controller } = run(world)

    expect(controller.stats.turnFires).toBe(1)
    // 真的转向了侧方向并且开了火。
    const turned = trace.find((t) => t.dir === 'up' && t.fire)
    expect(turned).toBeDefined()
    // 转回原路径方向继续向右走（不是停在侧方向）：末拍朝右，且列号推进了。
    expect(trace[trace.length - 1]!.dir).toBe('right')
    expect(trace[trace.length - 1]!.col).toBeGreaterThan(3)
  })

  it('没有机会 ⇒ 一次都不触发', () => {
    const world = makeWorld()
    const { controller } = run(world)
    expect(controller.stats.turnFires).toBe(0)
  })

  it('turnFire:false（配对旧臂）⇒ 一次都不触发', () => {
    const world = makeWorld()
    placeEnemy(world, 3, 18, 'basic', 'up')
    const { controller } = run(world, { turnFire: false })
    expect(controller.stats.turnFires).toBe(0)
  })
})
