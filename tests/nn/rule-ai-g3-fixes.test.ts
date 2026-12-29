/**
 * g3-t2000-rule-takeoff 三个问题的确定性回归（2026-12-17 用户口径）：
 *   ① 护盾期不需要 dodge：不躲敌弹/不绕火线，主动贴近到错开一格的站位交换伤害；
 *   ② 严禁向自家基地开火：开火方向按本拍实际提交朝向（moveDir / player.dir）判定；
 *   ③ 向敌人开火前判断是否被钢墙挡住（6px 弹丸带口径）；站定 SHOOT 也要躲来袭炮弹。
 */
import { describe, expect, it } from 'bun:test'
import { World } from '../../src/game/World'
import { Simulation } from '../../src/game/Simulation'
import { clearArena, makeBullet, placeEnemy, positionPlayer, seedWorld } from '../helpers'
import { CELL, GRID, TICK_MS, type Direction } from '../../src/constants'
import type { StageData } from '../../src/types'
import {
  GoalController,
  GOAL_HUNT,
  GOAL_NAVIGATE,
  GOAL_SHOOT,
  type GoalTokenLike,
} from '../../src/ai/rule'
import { baseInLine, centerCell, tankBlockingStep } from '../../src/ai/rule/grid'
import { blindShotScore, looseShotDir, muzzleOf, shootClassAt } from '../../src/ai/rule/lead'
import { matchKeyOf } from '../../src/ai/rule/goal-set'

function arena(): StageData {
  const tiles: string[] = []
  for (let r = 0; r < GRID; r++) tiles.push('.'.repeat(GRID))
  return { id: 9931, name: 'g3 fixes arena', tiles, enemies: ['basic'] }
}

function makeWorld(): World {
  const world = seedWorld(31)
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
  p.nextFireInterval = 400
  p.lastFire = -9999
  return world
}

/** 玩家头顶上方放一发向下飞的敌弹（横向偏移 dx px，距玩家中心 cellsUp 格）。 */
function enemyBulletAbove(world: World, cellsUp = 6, dx = 0): void {
  const p = world.player!
  const pcx = p.x + p.w / 2
  const bcy = p.y + p.h / 2 - cellsUp * CELL
  world.bullets.push(
    makeBullet({
      x: pcx + dx - 3,
      y: bcy - 3,
      dir: 'down',
      allegiance: 'enemy',
      isPlayer: false,
      speed: 4,
    }),
  )
}

function huntGoal(enemy: {
  id: number
  x: number
  y: number
  aiState?: unknown
  bonus?: boolean
}): GoalTokenLike {
  const c = centerCell(enemy as never)
  return {
    type: GOAL_HUNT,
    targetKind: 2,
    slot: 1,
    cell: Math.min(24, c.col) + 25 * Math.min(24, c.row),
    matchKey: matchKeyOf(undefined, !!enemy.bonus, c.col, c.row),
    trackId: enemy.id,
  }
}

describe('g3 ③ 钢墙挡住不开火（6px 弹丸带）', () => {
  it('shootClassAt：弹丸带 3px 压到钢墙 ⇒ blocked；无钢 ⇒ shoot；砖 ⇒ carve', () => {
    const world = makeWorld()
    // g3 0:15 几何：玩家 x=208（弹丸 x=221..227 跨 col13/14），钢墙在 col14 rows 8-9
    positionPlayer(world, 13, 12, 'up')
    const p = world.player!
    p.x = 208
    p.y = 206.9
    const m = muzzleOf(p, 'up')
    world.tileMap.grid[8]![14] = 'steel'
    world.tileMap.grid[9]![14] = 'steel'
    expect(shootClassAt(world, m.x, m.y, 'up')).toBe('blocked')

    // 盲射分也必须为 0（钢墙后的敌人打不到）
    const enemy = placeEnemy(world, 12, 2, 'armor', 'down')
    enemy.vx = 0
    enemy.vy = 0
    expect(blindShotScore(world, p, enemy, 'up')).toBe(0)
    // 差半格松枪（横向 1 格）同样必须判无解
    expect(looseShotDir(world, p, enemy, 1)).toBeNull()

    // 清掉钢墙 ⇒ 火线通
    world.tileMap.grid[8]![14] = 'empty'
    world.tileMap.grid[9]![14] = 'empty'
    expect(shootClassAt(world, m.x, m.y, 'up')).toBe('shoot')
    expect(blindShotScore(world, p, enemy, 'up')).toBeGreaterThan(0)
    expect(looseShotDir(world, p, enemy, 1)?.dir).toBe('up')

    // 先撞砖 ⇒ carve
    world.tileMap.grid[10]![14] = 'brick'
    expect(shootClassAt(world, m.x, m.y, 'up')).toBe('carve')
  })

  it('SHOOT 站定：钢墙挡着火线 ⇒ 不开火（旧版盲射分按「打到钢仍算 shoot」连打 11 发）', () => {
    const world = makeWorld()
    positionPlayer(world, 13, 12, 'up')
    const p = world.player!
    p.x = 208
    p.y = 206.9
    world.tileMap.grid[8]![14] = 'steel'
    world.tileMap.grid[9]![14] = 'steel'
    placeEnemy(world, 12, 2, 'armor', 'down')
    const ctl = new GoalController(world, {})
    const cell = centerCell(p).row * 25 + centerCell(p).col
    ctl.setGoals([{ type: GOAL_SHOOT, targetKind: 1, slot: 0, cell }])
    const sim = new Simulation(world, ctl)
    for (let t = 0; t < 5; t++) {
      sim.tick()
      ctl.endFrame()
      expect(ctl.isFiring()).toBe(false)
    }
  })
})

describe('g3 ② 严禁向自家基地开火（按实际开火方向判）', () => {
  it('贴基地朝左、路径首步 up 被挡车：不得沿旧朝向 left 打出子弹', () => {
    const world = makeWorld()
    // 基地在 cols 12-13 / rows 24-25；玩家 (240,368) 朝左 ⇒ 弹丸 y=381 跨 row23/24 直通基地
    positionPlayer(world, 15, 23, 'left')
    const p = world.player!
    p.x = 240
    p.y = 368
    expect(baseInLine(world, p, 'left')).toBe(true)
    // 正上方被敌车占住：下一步 up 的 2×2 足迹与它重叠 ⇒ 走 blocker 分支
    const blocker = placeEnemy(world, 15, 21, 'basic', 'down')
    expect(tankBlockingStep(world, p, 'up')?.id).toBe(blocker.id)
    const ctl = new GoalController(world, {})
    ctl.setGoals([{ type: GOAL_NAVIGATE, targetKind: 1, cell: 20 * 25 + 15 }])
    const sim = new Simulation(world, ctl)
    for (let t = 0; t < 10; t++) {
      sim.tick()
      ctl.endFrame()
      const fireDir = ctl.peekMoveDirection() ?? world.player!.dir
      if (ctl.isFiring()) expect(baseInLine(world, world.player!, fireDir)).toBe(false)
    }
    expect(world.baseHp).toBe(world.baseMaxHp)
  })
})

describe('g3 ① 护盾期不 dodge + ③ 提前躲炮弹', () => {
  it('SHOOT 站定遇来袭敌弹：无盾横移躲开；有盾不躲（保持站定）', () => {
    const shootGoal = (world: World): GoalTokenLike => {
      const c = centerCell(world.player!)
      return { type: GOAL_SHOOT, targetKind: 1, slot: 0, cell: c.row * 25 + c.col }
    }
    const runOne = (shield: boolean): Direction | null => {
      const world = makeWorld()
      positionPlayer(world, 10, 12, 'up')
      world.player!.shieldTimer = shield ? 5000 : 0
      enemyBulletAbove(world, 6, 0)
      placeEnemy(world, 2, 2, 'basic', 'down') // 远处不相关
      const ctl = new GoalController(world, {})
      ctl.setGoals([shootGoal(world)])
      const sim = new Simulation(world, ctl)
      sim.tick()
      ctl.endFrame()
      return ctl.getMoveDirection()
    }
    const noShield = runOne(false)
    expect(noShield === 'left' || noShield === 'right').toBe(true)
    expect(runOne(true)).toBeNull()
  })

  it('NAVIGATE 落点有敌弹：无盾绕步；有盾照直走（不需要 dodge）', () => {
    const run = (shield: boolean): (string | null)[] => {
      const world = makeWorld()
      positionPlayer(world, 6, 10, 'up')
      world.player!.shieldTimer = shield ? 5000 : 0
      // 下一格 (6,9) 的落点时间 ≈ 敌弹到达时间
      const p = world.player!
      const pcx = p.x + p.w / 2
      const targetY = p.y - CELL + CELL / 2
      world.bullets.push(
        makeBullet({
          x: pcx - 3,
          y: targetY - 4 * CELL - 3,
          dir: 'down',
          speed: 4.2,
        }),
      )
      const ctl = new GoalController(world, {})
      ctl.setGoals([{ type: GOAL_NAVIGATE, targetKind: 1, cell: 5 * 25 + 6 }])
      const sim = new Simulation(world, ctl)
      const dirs: (string | null)[] = []
      for (let t = 0; t < 3; t++) {
        sim.tick()
        ctl.endFrame()
        dirs.push(ctl.getMoveDirection())
      }
      return dirs
    }
    expect(run(false)[0]).not.toBe('up')
    expect(run(true)[0]).toBe('up')
  })

  // 2026-12-29 hard-s03 t3097 问题②用户口径覆盖旧「护盾 HUNT 完全零横移」字面断言：
  // 正面对峙允许错开半格与敌车交换伤害（错位不脱离敌车走廊），但不得横移逃跑躲弹，仍须贴近并开火。
  it('护盾期 HUNT：不逃跑躲弹（侧移 ≤1 格）、朝敌人贴近并开火交换伤害', () => {
    const world = makeWorld()
    positionPlayer(world, 5, 10, 'right')
    const p = world.player!
    const startX = p.x
    const startY = p.y
    p.shieldTimer = 5000
    // 敌车在正前方同一条线朝左（炮口压着玩家）：旧逻辑会躲/绕；护盾期应贴近交换伤害
    const enemy = placeEnemy(world, 12, 10, 'armor', 'left')
    enemy.vx = 0
    enemy.vy = 0
    enemy.nextFireInterval = 99999
    enemy.lastFire = world.frame * TICK_MS
    const ctl = new GoalController(world, {})
    ctl.setGoals([huntGoal(enemy)])
    const sim = new Simulation(world, ctl)
    let fired = 0
    let maxYDrift = 0
    for (let t = 0; t < 40; t++) {
      sim.tick()
      ctl.endFrame()
      ctl.getMoveDirection()
      maxYDrift = Math.max(maxYDrift, Math.abs(p.y - startY))
      if (ctl.isFiring()) fired += 1
    }
    expect(maxYDrift).toBeLessThanOrEqual(CELL)
    expect(p.x).toBeGreaterThan(startX)
    expect(fired).toBeGreaterThan(0)
  })
})
