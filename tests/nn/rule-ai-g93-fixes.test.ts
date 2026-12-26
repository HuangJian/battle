/**
 * g93-t2000-rule-takeoff 两个问题的确定性回归（2026-12-18 用户口径）：
 *   ① 转弯开火前用转弯后炮口（车体前缘中心）校验能否命中、避免被钢铁挡住；
 *      g93 几何下车体中心算得出 down 解，但炮口已压到 col6/row12 钢墙。
 *   ② player 与敌车边角互卡：转向时引擎垂直轴 snap 会先 snap 进对方边角再拒绝移动，
 *      造成永久 AABB 重叠死锁；必须识别并向反方向（远离敌车）移动脱离。
 */
import { describe, expect, it } from 'bun:test'
import { CELL, GRID } from '../../src/constants'
import type { StageData } from '../../src/types'
import type { World } from '../../src/game/World'
import { Simulation } from '../../src/game/Simulation'
import { GoalController, GOAL_HUNT, type GoalTokenLike } from '../../src/ai/rule'
import { hasShotSolution } from '../../src/ai/rule/aim'
import { centerCell, overlappingTank, snappedOverlapTank } from '../../src/ai/rule/grid'
import { matchKeyOf } from '../../src/ai/rule/goal-set'
import { clearArena, placeEnemy, seedWorld } from '../helpers'

function arenaWorld(): World {
  const tiles: string[] = []
  for (let r = 0; r < GRID; r++) tiles.push('.'.repeat(GRID))
  const stage: StageData = { id: 9993, name: 'g93 fixes arena', tiles, enemies: ['basic'] }
  const world = seedWorld(93)
  world.state = 'playing'
  world.loadStageData(stage, 0)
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
  p.lastFire = -100_000
  p.lastTurnMs = -100_000
  p.prevMoveDir = 'down'
  // g93 地图：row12 col6 钢铁（玩家在 col5 时向下炮口弹带压到 col6）
  world.tileMap.grid[12]![6] = 'steel'
  return world
}

/** g93 边角互卡几何：player (64,188) 上方，敌车在玩家左下角；玩家朝下、敌车朝下。 */
function makeCase(playerY: number): {
  world: World
  ctl: GoalController
  enemy: ReturnType<typeof placeEnemy>
} {
  const world = arenaWorld()
  const p = world.player!
  p.x = 80
  p.y = playerY
  p.dir = 'down'
  p.prevMoveDir = 'down'
  const enemy = placeEnemy(world, 4, 11, 'basic', 'down')
  enemy.x = 64
  enemy.y = 188.4
  enemy.hp = 40
  enemy.vx = 0
  enemy.vy = 0.98
  enemy.speed = 0.98
  enemy.moving = true
  enemy.spawnTimer = 0
  enemy.lastFire = -100_000
  enemy.nextFireInterval = 1_000_000
  const c = centerCell(enemy)
  const goal: GoalTokenLike = {
    type: GOAL_HUNT,
    targetKind: 2,
    slot: 1,
    trackId: enemy.id,
    cell: Math.min(24, c.col) + 25 * Math.min(24, c.row),
    matchKey: matchKeyOf(undefined, false, c.col, c.row),
  }
  const ctl = new GoalController(world, { replanEvery: 30, huntAnyTarget: true })
  ctl.setGoals([goal])
  return { world, ctl, enemy }
}

describe('Rule AI g93 炮口校验与边角互卡', () => {
  it('炮口压钢：车体中心有 down 解但炮口被 col6/row12 钢挡住 ⇒ hasShotSolution=false', () => {
    const { world, enemy } = makeCase(160)
    const p = world.player!
    expect(overlappingTank(world, p)).not.toBeNull() // 互卡已发生（旧版 bug 结果）
    expect(hasShotSolution(world, p, enemy)).toBe(false)
  })

  it('已互卡几何下不再向钢墙开 fireDir=down，并请求向远离敌车的方向脱离', () => {
    const { world, ctl } = makeCase(160)
    const p = world.player!
    const sim = new Simulation(world, ctl)
    const dirs: (string | null)[] = []
    for (let i = 0; i < 5; i++) {
      sim.tick()
      ctl.endFrame()
      for (const _e of world.consumeEvents()) {
        /* drain */
      }
      dirs.push(ctl.getMoveDirection())
    }
    expect(world.bullets.some((b) => b.isPlayer && b.dir === 'down')).toBe(false)
    expect(dirs.some((d) => d === 'up' || d === 'right')).toBe(true)
    expect(dirs.some((d) => d === 'left' || d === 'down')).toBe(false)
    Boolean(p)
  })

  it('转向会 snap 进敌车边角时改向反方向移动，避免永久互卡且不对钢墙开火', () => {
    // g93 k=920 前：player y=154.9 尚未重叠；水平转向会 snap y=160 压进敌车 188.4..220.4
    const { world, ctl } = makeCase(154.9)
    const p = world.player!
    expect(snappedOverlapTank(world, p, 'left')).not.toBeNull()
    expect(overlappingTank(world, p)).toBeNull()
    const sim = new Simulation(world, ctl)
    let sawOverlap = false
    let sawSteelBandDownShot = false
    let minY = p.y
    for (let i = 0; i < 40; i++) {
      sim.tick()
      ctl.endFrame()
      for (const _e of world.consumeEvents()) {
        /* drain */
      }
      if (overlappingTank(world, p)) sawOverlap = true
      // 契约是「不对钢墙 (6,12) 开火」：按 6px 弹丸带是否压住钢墙列 col6 判。
      // （s24 起玩家脱离后可换位到 x≈64 的干净列向下打敌车，弹带 80.7..86.7 离钢墙左缘 x=96 差 9px；
      //   旧代理「40 拍内无任何 down 弹 + 敌车不死」依赖旧版在原地僵站 16 拍错窗的被动行为。）
      if (
        world.bullets.some(
          (b) => b.isPlayer && b.dir === 'down' && b.x < 7 * CELL && b.x + 6 > 6 * CELL,
        )
      )
        sawSteelBandDownShot = true
      if (p.y < minY) minY = p.y
    }
    expect(sawOverlap).toBe(false)
    expect(sawSteelBandDownShot).toBe(false)
    expect(world.tileMap.grid[12]![6]).toBe('steel')
    expect(minY).toBeLessThan(154.9) // 已向反方向（上）脱离
  })
})
