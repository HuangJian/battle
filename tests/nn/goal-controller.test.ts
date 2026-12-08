/**
 * goal-controller.test.ts — P2 goal-conditioned controller（v1）的契约测试。
 *
 * 钉四件事：
 *   ① **确定性**：同 seed 两遍输入轨迹逐字节一致（AGENTS §2.3）；
 *   ② **canonical 优先级**：DEFEND > NAVIGATE，且弹槽（不可达/到达）会换下一个；
 *   ③ **真的能跑**：空地到达、砖墙凿穿到达、绝不把自家基地打穿；
 *   ④ **不依赖 God 链**：源码里不许出现 `src/ai/god/**` 或 `GodAIInput`（用户口径 2026-12-08：
 *      God 只做评估锚点，执行器不得回退到 God）。
 */
import { describe, expect, it } from 'bun:test'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { World } from '../../src/game/World'
import { Simulation } from '../../src/game/Simulation'
import { clearArena, placeEnemy, seedWorld } from '../helpers'
import { CELL, GRID } from '../../src/constants'
import type { StageData, Tank } from '../../src/types'
import {
  GoalController,
  GOAL_DEFEND,
  GOAL_HUNT,
  GOAL_NAVIGATE,
  GOAL_PICKUP,
  GOAL_SHOOT,
  type GoalTokenLike,
} from '../../src/nn/goal-controller'
import { matchKeyOf } from '../../src/nn/goal-set'

const N = 25

/** 空场（基地由 `clearArena` 放回 BASE_POS 的 2×2 鹰）——别在这里手搓 tile 行。 */
function arena(): StageData {
  const tiles: string[] = []
  for (let r = 0; r < GRID; r++) tiles.push('.'.repeat(GRID))
  return { id: 9901, name: 'P2 Arena', tiles, enemies: ['basic'] }
}

function makeWorld(): World {
  const world = seedWorld(7)
  world.state = 'playing'
  world.loadStageData(arena(), 0)
  clearArena(world)
  world.spawnQueue = []
  world.tanks = []
  world.enemiesSpawned = 0
  // 留一个「永不刷新」的敌人在账上：否则 `enemiesTotal=0` 会当场判 stageclear，
  // 控制器按 `state !== 'playing'` 直接停机（这不是控制器的问题，是夹具的问题）。
  world.enemiesTotal = 1
  world.enemiesRemaining = 1
  const p = world.player!
  p.spawnTimer = 0
  p.shieldTimer = 0
  p.x = 3 * CELL
  p.y = 20 * CELL
  p.dir = 'right'
  return world
}

function cellIndex(col: number, row: number): number {
  return row * N + col
}

/** 目标格是否已被坦克的 2×2 足迹覆盖（v1 的「到达」判据）。 */
function covered(shot: { col: number; row: number }, cell: number): boolean {
  const gc = cell % N
  const gr = (cell / N) | 0
  return gc >= shot.col && gc <= shot.col + 1 && gr >= shot.row && gr <= shot.row + 1
}

type Trace = { t: number; dir: string | null; fire: boolean; col: number; row: number }

function run(
  world: World,
  goals: GoalTokenLike[],
  ticks: number,
  opts: { replanEvery?: number; horizonTicks?: number } = {},
): { trace: Trace[]; controller: GoalController } {
  const controller = new GoalController(world, opts)
  const sim = new Simulation(world, controller)
  controller.setGoals(goals)
  const trace: Trace[] = []
  for (let t = 0; t < ticks; t++) {
    sim.tick()
    controller.endFrame()
    const p = world.player!
    trace.push({
      t,
      dir: controller.getMoveDirection(),
      fire: controller.isFiring(),
      col: (p.x / CELL) | 0,
      row: (p.y / CELL) | 0,
    })
  }
  return { trace, controller }
}

describe('goal-controller v1', () => {
  it('① 同 seed 两遍输入轨迹逐字节一致（零 RNG）', () => {
    const goals = [{ type: GOAL_NAVIGATE, targetKind: 1, cell: cellIndex(20, 3) }]
    const a = run(makeWorld(), goals, 300, { replanEvery: 10 })
    const b = run(makeWorld(), goals, 300, { replanEvery: 10 })
    expect(a.trace).toEqual(b.trace)
    expect(a.trace.some((x) => x.dir !== null)).toBe(true) // 真的走了，不是空跑
  })

  it('② canonical 优先级：DEFEND 压过 NAVIGATE，且弹槽后切下一个', () => {
    const near = cellIndex(9, 20) // 玩家右侧 6 格
    const far = cellIndex(22, 2)
    const { trace } = run(
      makeWorld(),
      [
        { type: GOAL_NAVIGATE, targetKind: 1, cell: far },
        { type: GOAL_DEFEND, targetKind: 1, cell: near },
      ],
      5,
    )
    // 第一拍就该朝 DEFEND（右），不是朝 far（上/右）
    expect(trace[0]!.dir).toBe('right')
  })

  it('②g canonical：SHOOT 压过 HUNT 和 NAVIGATE', () => {
    const world = makeWorld()
    const controller = new GoalController(world, { replanEvery: 10 })
    controller.setGoals([
      { type: GOAL_NAVIGATE, targetKind: 1, cell: cellIndex(22, 2) },
      { type: GOAL_HUNT, targetKind: 1, cell: cellIndex(14, 4) },
      { type: GOAL_SHOOT, targetKind: 1, cell: cellIndex(9, 20) },
    ])
    expect(controller.activeGoal?.type).toBe(GOAL_SHOOT)
  })

  it('③a 空地到达并在目标格停住', () => {
    const goal = cellIndex(20, 3)
    const { trace } = run(makeWorld(), [{ type: GOAL_NAVIGATE, targetKind: 1, cell: goal }], 900)
    const last = trace[trace.length - 1]!
    expect(covered(last, goal)).toBe(true)
    expect(last.dir).toBe(null) // 到达后 HOLD
  })

  it('③b 砖墙：先凿穿再到达', () => {
    const world = makeWorld()
    // 整列砌砖（row 0..24）：绕路不可行 ⇒ A* 只能给「凿墙路径」，这才测得到开火。
    // 只砌 5 格的话 A* 会选绕行（正确行为），用例就测不到凿墙分支了（实测踩过）。
    for (let r = 0; r < 25; r++) world.tileMap.grid[r]![8] = 'brick'
    const goal = cellIndex(14, 20)
    const { trace } = run(world, [{ type: GOAL_NAVIGATE, targetKind: 1, cell: goal }], 900)
    const last = trace[trace.length - 1]!
    expect(covered(last, goal)).toBe(true)
    expect(trace.some((x) => x.fire)).toBe(true) // 凿墙确实开了火
  })

  it('③c 正对基地列凿砖：基地不掉血', () => {
    // 口径：v1 的开火面只有「凿下一格砖」与「射线上先遇敌人」，两者都不可能有「基地先于
    // 任何阻挡」的射线 ⇒ `baseInLine` 是纵深防御、正常打不响。这里测的是**真危险**：
    // 在基地正上方凿砖时，砖被凿光后不许继续往基地打。
    const world = makeWorld()
    const p = world.player!
    p.x = 11 * CELL
    p.y = 20 * CELL
    p.dir = 'down'
    // 两列都砌砖：坦克 2 格宽、正面朝下时子弹走的是中列（col 12），
    // 只砌 col 11 的话子弹根本不碰那块砖（实测：控制器会正确地拒绝开火）。
    world.tileMap.grid[23]![11] = 'brick'
    world.tileMap.grid[23]![12] = 'brick'
    const baseHp0 = world.baseHp
    const { trace } = run(
      world,
      [{ type: GOAL_NAVIGATE, targetKind: 1, cell: cellIndex(11, 23) }],
      400,
    )
    expect(trace.some((x) => x.fire)).toBe(true) // 确实凿过砖
    expect(world.baseHp).toBe(baseHp0) // 但基地一滴血没掉
  })

  it('③d 不可达目标被弹槽，转为下一个可达目标', () => {
    const world = makeWorld()
    world.tileMap.grid[20]![6] = 'steel' // 目标格本身不可通行 ⇒ 必须弹槽
    const okGoal = cellIndex(6, 16)
    const { trace, controller } = run(
      world,
      [
        { type: GOAL_NAVIGATE, targetKind: 1, cell: cellIndex(6, 20) },
        { type: GOAL_NAVIGATE, targetKind: 1, cell: okGoal },
      ],
      400,
    )
    expect(controller.stats.unreachable).toBeGreaterThan(0)
    const last = trace[trace.length - 1]!
    expect(covered(last, okGoal)).toBe(true)
  })

  it('②b 多目标集合：canonical 序仲裁 + 弹槽计数不变式', () => {
    const world = makeWorld()
    const controller = new GoalController(world, { replanEvery: 10 })
    const sim = new Simulation(world, controller)
    controller.setGoals([
      { type: GOAL_NAVIGATE, targetKind: 1, cell: cellIndex(22, 2) },
      { type: GOAL_PICKUP, targetKind: 1, cell: cellIndex(20, 3) },
      { type: GOAL_DEFEND, targetKind: 1, cell: cellIndex(9, 20) },
    ])
    // 注入即按 canonical 序重排：DEFEND 先走，且集合大小/当前下标可读（P2 多目标读数靠它）。
    expect(controller.goalCount).toBe(3)
    expect(controller.activeGoal?.type).toBe(GOAL_DEFEND)
    expect(controller.activeIndex).toBe(0)

    for (let t = 0; t < 1800 && controller.stats.completed < 3; t++) {
      sim.tick()
      controller.endFrame()
    }
    const s = controller.stats
    expect(s.completed).toBeGreaterThanOrEqual(2) // 真的在走完目标，不是空跑
    expect(s.switches).toBe(s.completed + s.expired + s.unreachable + s.invalid + s.targetGone)
    expect(controller.activeIndex).toBeGreaterThanOrEqual(s.completed)
  })

  it('②c 不可达弹槽也计入 switches（不变式在所有弹槽点成立）', () => {
    const world = makeWorld()
    world.tileMap.grid[20]![6] = 'steel' // 目标格本身不可通行 ⇒ replan 失败即弹槽
    const controller = new GoalController(world, { replanEvery: 10 })
    const sim = new Simulation(world, controller)
    controller.setGoals([{ type: GOAL_DEFEND, targetKind: 1, cell: cellIndex(6, 20) }])
    for (let t = 0; t < 60; t++) {
      sim.tick()
      controller.endFrame()
    }
    const s = controller.stats
    expect(s.unreachable).toBeGreaterThan(0)
    expect(s.switches).toBe(s.completed + s.expired + s.unreachable + s.invalid + s.targetGone)
    expect(controller.activeGoal).toBe(null) // 全弹完 ⇒ HOLD
  })

  /** 实体目标的 matchKey：与 extractor 同口径（tier / bonus / 中心格 cell26）。 */
  function huntGoal(enemy: Tank): GoalTokenLike {
    const col = Math.floor((enemy.x + enemy.w / 2) / CELL)
    const row = Math.floor((enemy.y + enemy.h / 2) / CELL)
    return {
      type: GOAL_HUNT,
      targetKind: 2,
      slot: 1,
      cell: cellIndex(col, row),
      matchKey: matchKeyOf(enemy.aiState?.level, !!enemy.bonus, col, row),
    }
  }

  function shootGoal(enemy: Tank): GoalTokenLike {
    return { ...huntGoal(enemy), type: GOAL_SHOOT }
  }

  it('②d A1 重锚：敌人移动时驾驶格跟着更新（不冻结在注入格）', () => {
    const world = makeWorld()
    world.enemiesTotal = 999 // 别让「打死一个」判成 stageclear
    world.enemiesRemaining = 999
    const enemy = placeEnemy(world, 14, 4)
    const controller = new GoalController(world, { replanEvery: 10 })
    const sim = new Simulation(world, controller)
    controller.setGoals([huntGoal(enemy)])
    for (let i = 0; i < 5; i++) {
      sim.tick()
      controller.endFrame()
    }
    const before = controller.activeGoalCell
    // 每拍挪 1 格（在 drift ≤2 的容差内）：重锚应持续命中，驾驶格跟着敌人走。
    for (let i = 0; i < 4; i++) {
      enemy.x += CELL
      sim.tick()
      controller.endFrame()
    }
    expect(controller.stats.reanchors).toBeGreaterThan(0)
    expect(controller.stats.invalid).toBe(0)
    expect(controller.activeGoalCell).not.toEqual(before)
  })

  it('②e A1 目标被消灭 ⇒ targetGone 作废（不是匹配失败）', () => {
    const world = makeWorld()
    world.enemiesTotal = 999
    world.enemiesRemaining = 999
    const enemy = placeEnemy(world, 14, 4)
    const controller = new GoalController(world, { replanEvery: 10 })
    const sim = new Simulation(world, controller)
    controller.setGoals([huntGoal(enemy)])
    sim.tick()
    controller.endFrame()
    enemy.alive = false // 目标消失：重锚找不到 ⇒ 3 拍后 valid=0
    for (let i = 0; i < 5; i++) {
      sim.tick()
      controller.endFrame()
    }
    const s = controller.stats
    expect(s.targetGone).toBe(1)
    expect(s.invalid).toBe(0) // 敌人没了 ≠ 认不出
    expect(s.switches).toBe(s.completed + s.expired + s.unreachable + s.invalid + s.targetGone)
    expect(controller.activeGoal).toBe(null)
  })

  it('②f A1 敌人尚在但 matchKey 不匹配 ⇒ valid=0（真失配桶）', () => {
    const world = makeWorld()
    world.enemiesTotal = 999
    world.enemiesRemaining = 999
    const enemy = placeEnemy(world, 14, 4)
    const controller = new GoalController(world, { replanEvery: 10 })
    const sim = new Simulation(world, controller)
    const goal = huntGoal(enemy)
    // 故意把 tier 改成 enemy 不可能匹配的值（敌人活着，但 matchKey 对不上）
    const key = goal.matchKey ?? 0
    controller.setGoals([{ ...goal, matchKey: (key & ~7) | 7 }])
    for (let i = 0; i < 5; i++) {
      sim.tick()
      controller.endFrame()
    }
    const s = controller.stats
    expect(s.invalid).toBe(1)
    expect(s.targetGone).toBe(0)
    expect(s.switches).toBe(s.completed + s.expired + s.unreachable + s.invalid + s.targetGone)
  })

  it('②h SHOOT：有拦截解 ⇒ 开火；命中才完成（不要求击杀/到达）', () => {
    const world = makeWorld()
    world.enemiesTotal = 999
    world.enemiesRemaining = 999
    world.player!.lastFire = -9999 // 枪已就绪（否则出生冷却 ~30 拍）
    const enemy = placeEnemy(world, 10, 20)
    const controller = new GoalController(world, { replanEvery: 10 })
    const sim = new Simulation(world, controller)
    controller.setGoals([shootGoal(enemy)])
    for (let i = 0; i < 5; i++) {
      sim.tick()
      controller.endFrame()
    }
    expect(controller.stats.shots).toBe(1)
    expect(controller.stats.completed).toBe(0) // 子弹还在飞，命中前不算完成
    enemy.hp -= 1 // 模拟命中（现阶段 hit is enough）
    sim.tick()
    controller.endFrame()
    expect(controller.stats.hits).toBe(1)
    expect(controller.stats.completed).toBe(1)
    expect(controller.activeGoal).toBe(null)
    expect((world.player!.x / CELL) | 0).toBe(3) // 没有追到敌人格
  })

  it('②i HUNT：背击站位 ⇒ 开火但目标保留；命中后才完成', () => {
    const world = makeWorld()
    world.enemiesTotal = 999
    world.enemiesRemaining = 999
    world.player!.lastFire = -9999
    // 敌人朝下 ⇒ 背击站位在它上方；玩家先站到背后。
    world.player!.x = 10 * CELL
    world.player!.y = 6 * CELL
    world.player!.dir = 'down'
    const enemy = placeEnemy(world, 10, 10, 'basic', 'down')
    const controller = new GoalController(world, { replanEvery: 10 })
    const sim = new Simulation(world, controller)
    controller.setGoals([huntGoal(enemy)])
    sim.tick()
    controller.endFrame()
    expect(controller.stats.shots).toBe(1)
    expect(controller.stats.completed).toBe(0)
    expect(controller.activeGoal?.type).toBe(GOAL_HUNT)
    enemy.hp -= 1
    sim.tick()
    controller.endFrame()
    expect(controller.stats.hits).toBe(1)
    expect(controller.stats.completed).toBe(1)
    expect(controller.activeGoal).toBe(null)
  })

  it('②j HUNT 站位面门：侧击 vs 远处背击 ⇒ 先打侧击', () => {
    const world = makeWorld()
    world.enemiesTotal = 999
    world.enemiesRemaining = 999
    world.player!.lastFire = -9999
    world.player!.x = 5 * CELL
    world.player!.y = 10 * CELL
    world.player!.dir = 'right'
    const enemy = placeEnemy(world, 10, 10, 'basic', 'down')
    const controller = new GoalController(world, { replanEvery: 10 })
    const sim = new Simulation(world, controller)
    controller.setGoals([huntGoal(enemy)])
    sim.tick()
    controller.endFrame()
    // 背击站位在 (10,7)，距玩家 8 格 ⇒ 不为它等待，先打当前侧击。
    expect(controller.stats.shots).toBe(1)
    expect(controller.stats.completed).toBe(0)
  })

  it('④ 源码不依赖 God 链（无 ai/god、无 GodAIInput）', () => {
    const src = readFileSync(
      join(import.meta.dir, '..', '..', 'src', 'nn', 'goal-controller.ts'),
      'utf8',
    )
    // 只判 import 与调用面：注释里为了解释「为什么不用旧版」会提到这些名字。
    expect(/from\s+'[^']*ai\/god/.test(src)).toBe(false)
    expect(/GodAIInput/.test(src.replace(/\/\*[\s\S]*?\*\//g, '').replace(/\/\/.*$/gm, ''))).toBe(
      false,
    )
    expect(src.includes('Math.random')).toBe(false)
  })
})
