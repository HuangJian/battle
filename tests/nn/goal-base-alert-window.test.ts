/**
 * goal-base-alert-window.test.ts — 回防窗口（2026-12-13）。
 *
 * 用户口径：「基地第一次掉血就开一个回防窗口（N 拍内把 DEFEND/HUNT 插到队首），
 * 并限制追击距离」。窗口内放宽旧门（目标数 / 严格判据 / 环墙 / 半径与朝向）；
 * 窗口外保留旧门，防止把隔着墙的车也抓进来（g29 的 955 事故）。
 *
 * 曾试并否决：「不等掉血、已经能打到基地就插队」（`urgentBaseThreat`）——
 * 整局 185 局 122→119 胜、拆家 44→50 ⇒ 已删除，不要再加回来。
 */
import { describe, expect, it } from 'bun:test'
import { CELL } from '../../src/constants'
import { World } from '../../src/game/World'
import { Simulation } from '../../src/game/Simulation'
import { GOAL_HUNT, GoalController, type GoalTokenLike } from '../../src/ai/rule'
import { matchKeyOf } from '../../src/ai/rule/goal-set'
import { makeEmptyStage, placeEnemy, positionPlayer, seedWorld } from '../helpers'

const N = 25

function makeWorld(): World {
  const world = seedWorld(11)
  world.state = 'playing'
  world.loadStageData(makeEmptyStage(), 0)
  world.spawnQueue = []
  world.tanks = []
  world.enemiesSpawned = 0
  world.enemiesTotal = 2
  world.enemiesRemaining = 2
  const p = world.player!
  p.spawnTimer = 0
  p.shieldTimer = 0
  return world
}

interface EnemyLike {
  id: number
  x: number
  y: number
  w: number
  h: number
  aiState?: { level?: string }
  bonus?: boolean
}

function huntGoal(enemy: EnemyLike): GoalTokenLike {
  const col = Math.floor((enemy.x + enemy.w / 2) / CELL)
  const row = Math.floor((enemy.y + enemy.h / 2) / CELL)
  return {
    type: GOAL_HUNT,
    targetKind: 2,
    slot: 1,
    cell: row * N + col,
    matchKey: matchKeyOf(enemy.aiState?.level, !!enemy.bonus, col, row),
    trackId: enemy.id,
  }
}

function run(
  world: World,
  goals: GoalTokenLike[],
  ticks: number,
  onTick?: (t: number) => void,
): GoalController {
  const controller = new GoalController(world, { huntBaseFallback: true })
  const sim = new Simulation(world, controller)
  controller.setGoals(goals)
  for (let t = 0; t < ticks; t++) {
    onTick?.(t)
    sim.tick()
    controller.endFrame()
  }
  return controller
}

/** 把 2×2 的坦克用钢墙封死：它打不到基地、也走不动（用来单独测「挨打窗口」）。 */
function boxIn(world: World, col: number, row: number): void {
  for (let c = col - 1; c <= col + 2; c++) {
    world.tileMap.set(c, row - 1, 'steel')
    world.tileMap.set(c, row + 2, 'steel')
  }
  for (let r = row; r <= row + 1; r++) {
    world.tileMap.set(col - 1, r, 'steel')
    world.tileMap.set(col + 2, r, 'steel')
  }
}

describe('回防窗口', () => {
  it('① 隔墙、朝别处的车不插队（g29 守门：窗口外不许乱抓）', () => {
    const world = makeWorld()
    positionPlayer(world, 3, 4, 'right')
    // 离基地 5 格、朝上（上方没有基地车道），前面还有一排砖。
    placeEnemy(world, 14, 21, 'basic', 'up')
    for (let c = 10; c <= 15; c++) world.tileMap.set(c, 19, 'brick')
    const far = placeEnemy(world, 20, 3, 'basic', 'left')
    const ctl = run(world, [huntGoal(far)], 2)
    expect(ctl.goals[0]?.trackId).toBe(far.id)
  })

  it('② 基地挨打后：封死、打不到基地的车也算威胁（窗口内）', () => {
    const world = makeWorld()
    positionPlayer(world, 3, 4, 'right')
    const near = placeEnemy(world, 16, 19, 'basic', 'up')
    boxIn(world, 16, 19)
    const far = placeEnemy(world, 20, 3, 'basic', 'left')
    const ctl = run(world, [huntGoal(far)], 4, (t) => {
      if (t === 1) world.baseHp -= 1
    })
    expect(ctl.goals[0]?.trackId).toBe(near.id)
  })

  it('③ 窗口过期 ⇒ 不再插队（外部重注入后留在原目标）', () => {
    const world = makeWorld()
    positionPlayer(world, 3, 4, 'right')
    const near = placeEnemy(world, 16, 19, 'basic', 'up')
    boxIn(world, 16, 19)
    const far = placeEnemy(world, 20, 3, 'basic', 'left')
    const ctl = run(world, [huntGoal(far)], 3, (t) => {
      if (t === 1) world.baseHp -= 1
    })
    expect(ctl.goals[0]?.trackId).toBe(near.id) // 窗口内确实插了队
    ctl.setGoals([huntGoal(far)]) // 外部目标层重注入 = 丢掉落回的 HUNT
    world.frame += 1000 // 窗口过期
    ctl.getMoveDirection() // 触发一次 refresh
    expect(ctl.goals[0]?.trackId).toBe(far.id)
  })
})
