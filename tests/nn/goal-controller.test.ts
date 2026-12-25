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
import { readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { World } from '../../src/game/World'
import { Simulation } from '../../src/game/Simulation'
import { clearArena, placeEnemy, positionPlayer, seedWorld } from '../helpers'
import { CELL, GRID, TICK_MS } from '../../src/constants'
import type { Bullet, StageData, Tank } from '../../src/types'
import {
  GoalController,
  GOAL_DEFEND,
  GOAL_HUNT,
  GOAL_NAVIGATE,
  GOAL_PICKUP,
  GOAL_SHOOT,
  type GoalTokenLike,
} from '../../src/ai/rule'
import { matchKeyOf } from '../../src/ai/rule/goal-set'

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
  opts: { replanEvery?: number; horizonTicks?: number; laneWait?: boolean } = {},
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

  it('⑤ 下一步被敌车占住 ⇒ 原地开火清路（不顶着干等）', () => {
    const world = makeWorld()
    placeEnemy(world, 5, 20) // 玩家在 (3,20)，右移一步的 2×2 足迹 = cols 4..5 / rows 20..21
    const goals = [{ type: GOAL_NAVIGATE, targetKind: 1, cell: cellIndex(20, 20) }]
    const { trace } = run(world, goals, 40)
    expect(trace.some((x) => x.fire)).toBe(true)
    // 不硬顶：开火期间不要求它穿过敌车（敌车血量/冷却不在本测范围）
    expect(trace.every((x) => x.col <= 3 || x.fire)).toBe(true)
  })

  it('⑥ laneWait：只在掩体后等窗口（看得见就不等）', () => {
    // 看得见：敌车在 (7,22) 朝上（32×32 ⇒ 枪口在 col 8），玩家在 (7,20) 右跨的新格
    // (8,20)/(8,21) 压在射线上，但视线无遮挡 ⇒ 不等（停下来 = 送它转身瞄准）。
    const goals = [{ type: GOAL_NAVIGATE, targetKind: 1, cell: cellIndex(20, 20) }]
    const seen = makeWorld()
    positionPlayer(seen, 7, 20, 'right')
    const e = placeEnemy(seen, 7, 22, 'basic', 'up')
    e.nextFireInterval = 800
    e.lastFire = seen.frame * TICK_MS - (800 - 3 * TICK_MS) // 还剩 3 拍开枪
    const a = run(seen, goals, 1, { laneWait: true })
    expect(a.trace[0]!.dir).toBe('right')
    expect(a.controller.stats.laneWaits).toBe(0)

    // 看不见：敌车在 (6,24) 朝上（枪口 col 7），玩家在 (8,20) 左跨的新格 (7,20)/(7,21)
    // 压在射线上；(8,22) 的砖挡住斜向视线但不挡 col 7 的射线 ⇒ 允许等。
    const hidden = makeWorld()
    positionPlayer(hidden, 8, 20, 'left')
    hidden.tileMap.set(8, 22, 'brick')
    const e2 = placeEnemy(hidden, 6, 24, 'basic', 'up')
    e2.nextFireInterval = 800
    e2.lastFire = hidden.frame * TICK_MS - (800 - 3 * TICK_MS)
    const b = run(hidden, [{ type: GOAL_NAVIGATE, targetKind: 1, cell: cellIndex(2, 20) }], 1, {
      laneWait: true,
    })
    expect(b.trace[0]!.dir).toBe(null)
    // `getMoveDirection()` 会再触发一次 refresh（懒求值），计数按「拍」不按「次」⇒ ≥1。
    expect(b.controller.stats.laneWaits).toBeGreaterThanOrEqual(1)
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
    // 两列都砌砖（row 22，基地环墙上方非环墙砖）：坦克 2 格宽、正面朝下时子弹走中列，
    // 只砌 col 11 的话子弹根本不碰那块砖（实测：控制器会正确地拒绝开火）。
    world.tileMap.grid[22]![11] = 'brick'
    world.tileMap.grid[22]![12] = 'brick'
    const baseHp0 = world.baseHp
    const { trace } = run(
      world,
      [{ type: GOAL_NAVIGATE, targetKind: 1, cell: cellIndex(11, 22) }],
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
      trackId: enemy.id, // 与真实注入一致（entityGoal 会带；宽松匹配只在目标集内退化）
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

  it('②g2 A1 时间放宽：排在后面的同型目标隔几十拍才轮到，仍能重锚（不判 invalid）', () => {
    const world = makeWorld()
    world.enemiesTotal = 999
    world.enemiesRemaining = 999
    const first = placeEnemy(world, 14, 4)
    const second = placeEnemy(world, 4, 20)
    const controller = new GoalController(world, { replanEvery: 10 })
    const sim = new Simulation(world, controller)
    // 两个 HUNT 同类型 ⇒ 稳定排序保持注入序：first 先执行，second 的 matchKey 会一直放到「过期」。
    controller.setGoals([huntGoal(first), huntGoal(second)])
    sim.tick()
    controller.endFrame()
    // second 在 60 拍里挪开 5 格（远超固定 ±2 窗口，但在「速度上界」内）。
    for (let i = 0; i < 60; i++) {
      second.x += i % 12 === 0 ? CELL : 0
      sim.tick()
      controller.endFrame()
    }
    first.alive = false // first 被清掉 ⇒ 轮到 second
    first.hp = 0
    for (let i = 0; i < 4; i++) {
      sim.tick()
      controller.endFrame()
    }
    const s = controller.stats
    expect(s.invalid).toBe(0) // 旧版固定 ±2 ⇒ 这里必然 3 拍失配
    expect(controller.activeGoal?.type).toBe(GOAL_HUNT)
    expect(controller.activeGoalCell).not.toBeNull()
  })

  it('②e A1 目标被消灭 ⇒ SHOOT 记 targetGone；HUNT 记完成（击杀即完成）', () => {
    const world = makeWorld()
    world.enemiesTotal = 999
    world.enemiesRemaining = 999
    const enemy = placeEnemy(world, 14, 4)
    const controller = new GoalController(world, { replanEvery: 10 })
    const sim = new Simulation(world, controller)
    // SHOOT：目标在命中前消失 ⇒ 不是完成，是 targetGone
    controller.setGoals([shootGoal(enemy)])
    sim.tick()
    controller.endFrame()
    enemy.alive = false // 目标消失：重锚找不到 ⇒ 3 拍后 valid=0
    for (let i = 0; i < 5; i++) {
      sim.tick()
      controller.endFrame()
    }
    const s = controller.stats
    expect(s.targetGone).toBe(1)
    expect(s.completed).toBe(0)
    expect(s.invalid).toBe(0) // 敌人没了 ≠ 认不出
    expect(s.switches).toBe(s.completed + s.expired + s.unreachable + s.invalid + s.targetGone)
    expect(controller.activeGoal).toBe(null)

    // HUNT：击杀就是完成（2026-12-10 口径），不是 targetGone。
    const world2 = makeWorld()
    world2.enemiesTotal = 999
    world2.enemiesRemaining = 999
    const e2 = placeEnemy(world2, 14, 4)
    const c2 = new GoalController(world2, { replanEvery: 10 })
    const sim2 = new Simulation(world2, c2)
    c2.setGoals([huntGoal(e2)])
    sim2.tick()
    c2.endFrame()
    e2.hp = 0
    e2.alive = false
    sim2.tick()
    c2.endFrame()
    expect(c2.stats.completed).toBe(1)
    expect(c2.stats.targetGone).toBe(0)
  })

  it('②e2 HUNT 一枪不死不弹槽：命中 ≠ 完成，敌方仍在 ⇒ 继续打', () => {
    const world = makeWorld()
    world.enemiesTotal = 999
    world.enemiesRemaining = 999
    world.player!.lastFire = -9999
    world.player!.x = 10 * CELL
    world.player!.y = 6 * CELL
    world.player!.dir = 'down'
    const enemy = placeEnemy(world, 10, 10, 'basic', 'down')
    const controller = new GoalController(world, { replanEvery: 10 })
    const sim = new Simulation(world, controller)
    controller.setGoals([huntGoal(enemy)])
    sim.tick()
    controller.endFrame()
    expect(controller.stats.shots).toBeGreaterThanOrEqual(1)
    enemy.hp -= 1 // 命中但没死（basic 有 2 HP）
    sim.tick()
    controller.endFrame()
    expect(controller.stats.hits).toBe(1)
    expect(controller.stats.completed).toBe(0)
    expect(controller.activeGoal?.type).toBe(GOAL_HUNT)
  })

  it('②f A1 敌人尚在但 matchKey 不匹配 ⇒ valid=0（真失配桶）', () => {
    const world = makeWorld()
    world.enemiesTotal = 999
    world.enemiesRemaining = 999
    const enemy = placeEnemy(world, 14, 4)
    // `huntRelaxMatch` 缺省开（2026-12-11）：身份失配退化为最近存活敌车。
    // 本例钉的是**配对旧臂**（显式关掉宽松匹配）的「真失配」语义。
    const controller = new GoalController(world, { replanEvery: 10, huntRelaxMatch: false })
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

  it('②f2 HUNT 宽松匹配：matchKey 失配但敌车尚在 ⇒ 退化最近敌车，不判 invalid', () => {
    // 2026-12-11 hunt 配对实测：排队目标常因漂移预算/tier 变化被反复判 invalid
    // （invalid 计数以千计、干等 500+ 拍）⇒ HUNT/ATTACK 退化为「最近存活敌车」。
    const world = makeWorld()
    world.enemiesTotal = 999
    world.enemiesRemaining = 999
    const enemy = placeEnemy(world, 14, 4)
    const controller = new GoalController(world, { replanEvery: 10 }) // 缺省 relax 开
    const sim = new Simulation(world, controller)
    const goal = huntGoal(enemy)
    const key = goal.matchKey ?? 0
    controller.setGoals([{ ...goal, matchKey: (key & ~7) | 7 }])
    for (let i = 0; i < 5; i++) {
      sim.tick()
      controller.endFrame()
    }
    const s = controller.stats
    expect(s.invalid).toBe(0)
    expect(s.mismatches).toBe(0) // 每拍都兜底成功
    expect(controller.trackedId).toBe(enemy.id)
  })

  it('②h SHOOT：有拦截解 ⇒ 开火；命中/击杀都**不**弹槽（SHOOT 是位置，不是目标）', () => {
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
    enemy.hp = 1 // 命中但没死（basic 有 2 HP）
    enemy.hitCount = (enemy.hitCount ?? 0) + 1
    sim.tick()
    controller.endFrame()
    expect(controller.stats.hits).toBe(1)
    // 2026-12-13 用户口径：SHOOT 是**狙击位置**，不是打击目标 ⇒ 命中不弹槽、击杀也不弹槽。
    expect(controller.stats.completed).toBe(0)
    expect(controller.activeGoal?.type).toBe(GOAL_SHOOT)
    enemy.hp = 0
    enemy.alive = false
    // 目标被消灭 ⇒ A1 连续失配 `A1_MISMATCH_PATIENCE` 拍后按 targetGone 弹槽（不是命中/击杀弹槽）。
    for (let i = 0; i < 5; i++) {
      sim.tick()
      controller.endFrame()
    }
    expect(controller.stats.completed).toBe(0)
    expect(controller.stats.targetGone).toBe(1)
    expect(controller.activeGoal).toBe(null)
    expect((world.player!.x / CELL) | 0).toBe(3) // 没有追到敌人格
  })

  it('②k SHOOT 清火线（shootCarve）：正前方只隔砖、砖后有敌 ⇒ 朝砖开火；关掉则砖不动', () => {
    const run = (carve: boolean): boolean => {
      const world = makeWorld()
      world.enemiesTotal = 999
      world.enemiesRemaining = 999
      const p = world.player!
      p.dir = 'up'
      p.lastFire = -9999
      // 玩家 (3,20) 正上方 row 18 两列砖（一发 4px 弹同时覆盖 3/4 两格）；砖后 (3,12) 有辆朝右的车
      for (let c = 3; c <= 4; c++) world.tileMap.grid[18]![c] = 'brick'
      placeEnemy(world, 3, 12, 'basic', 'right')
      const controller = new GoalController(world, { replanEvery: 10, shootCarve: carve })
      const sim = new Simulation(world, controller)
      controller.setGoals([{ type: GOAL_SHOOT, targetKind: 1, cell: 3 + 25 * 20 }])
      for (let i = 0; i < 16; i++) {
        sim.tick()
        controller.endFrame()
      }
      // 砖被打掉 = 凿开了火线（`stats.shots` 只记 `tryDirectFire` 的枪，这里看世界）
      return world.tileMap.grid[18]![3] !== 'brick'
    }
    expect(run(true)).toBe(true)
    expect(run(false)).toBe(false)
  })

  it('②l SHOOT 空闲转向（shootIdleFace）：朝向被砖挡、别处通透 ⇒ 转向那条走廊', () => {
    const run = (face: boolean): { dir: string; faces: number } => {
      const world = makeWorld()
      world.enemiesTotal = 999
      world.enemiesRemaining = 999
      const p = world.player!
      p.dir = 'up'
      p.lastFire = -9999
      for (let c = 3; c <= 4; c++) world.tileMap.grid[18]![c] = 'brick'
      placeEnemy(world, 3, 4, 'basic', 'right') // 远在另一头，带不进任何「现在能打」
      const controller = new GoalController(world, { replanEvery: 10, shootIdleFace: face })
      const sim = new Simulation(world, controller)
      controller.setGoals([{ type: GOAL_SHOOT, targetKind: 1, cell: 3 + 25 * 20 }])
      for (let i = 0; i < 4; i++) {
        sim.tick()
        controller.endFrame()
      }
      return { dir: p.dir, faces: controller.stats.idleFaces }
    }
    const on = run(true)
    expect(on.dir).toBe('right') // 右侧通路最长（19 格）
    expect(on.faces).toBeGreaterThan(0)
    const off = run(false)
    expect(off.dir).toBe('up') // 关掉就继续朝墙站
    expect(off.faces).toBe(0)
  })

  it('②i HUNT：背击站位 ⇒ 开火但目标保留；击杀后才完成', () => {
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
    enemy.hp = 0
    enemy.alive = false
    sim.tick()
    controller.endFrame()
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

  /** G1 敌弹夹具：玩家上方 `dyCells` 格、同列、向下逼近（dodge-l0 只读几何）。 */
  function enemyBulletAbove(world: World, dyCells: number): void {
    const p = world.player!
    world.bullets.push({
      id: 9001,
      x: p.x + p.w / 2 - 3,
      y: p.y + p.h / 2 - 3 + dyCells * CELL,
      w: 6,
      h: 6,
      dir: 'down',
      speed: 4,
      alive: true,
      isPlayer: false,
      allegiance: 'enemy',
    } as unknown as Bullet)
  }

  it('④a G1 dodge：弹道内改判横移（perp）并计数', () => {
    const world = makeWorld()
    // 2026-12-11 起 dodge 缺省关（逐拍对齐：开启时受击反而高），这里显式打开测机制本身。
    const controller = new GoalController(world, { replanEvery: 30, dodge: true })
    const sim = new Simulation(world, controller)
    controller.setGoals([{ type: GOAL_NAVIGATE, targetKind: 1, cell: cellIndex(3, 14) }])
    // 先沿路走 15 拍：转向冷却（hard 200ms ≈ 12 拍）过期后横移才会被引擎接受。
    for (let i = 0; i < 15; i++) {
      sim.tick()
      controller.endFrame()
    }
    enemyBulletAbove(world, -2)
    sim.tick()
    controller.endFrame()
    const d = controller.getMoveDirection()
    expect(d === 'left' || d === 'right').toBe(true)
    // 测试末尾的 getMoveDirection() 本身会再刷新一拍（世界已前进），所以只下限断言。
    expect(controller.stats.dodges).toBeGreaterThanOrEqual(1)
    expect(controller.stats.dodgePerp).toBe(controller.stats.dodges)
  })

  it('④b G1 转向冷却内不强转：只允许引擎本拍会执行的方向', () => {
    const world = makeWorld()
    const p = world.player!
    world.rules = { ...world.rules, turnCooldownMs: 200 }
    p.dir = 'up'
    p.prevMoveDir = 'up'
    p.lastTurnMs = 0 // 本拍仍在冷却窗口内
    enemyBulletAbove(world, -2)
    const controller = new GoalController(world, { replanEvery: 30, dodge: true })
    const sim = new Simulation(world, controller)
    controller.setGoals([{ type: GOAL_NAVIGATE, targetKind: 1, cell: cellIndex(3, 14) }])
    sim.tick()
    controller.endFrame()
    // 横移/后退都要转向，冷却内会被引擎整条回退 ⇒ 不覆盖，只沿已接受方向走（或停车）。
    expect(controller.stats.dodges).toBe(0)
    const d = controller.getMoveDirection()
    expect(d === 'up' || d === null).toBe(true)
  })

  it('④d dodge 缺省关（2026-12-11 默认翻转）：同一夹具下不触发', () => {
    const world = makeWorld()
    const controller = new GoalController(world, { replanEvery: 30 })
    const sim = new Simulation(world, controller)
    controller.setGoals([{ type: GOAL_NAVIGATE, targetKind: 1, cell: cellIndex(3, 14) }])
    for (let i = 0; i < 15; i++) {
      sim.tick()
      controller.endFrame()
    }
    enemyBulletAbove(world, -2)
    sim.tick()
    controller.endFrame()
    expect(controller.stats.dodges).toBe(0)
  })

  it('④c G1 路径消费：偏离上一格不丢步，立即重规划', () => {
    const world = makeWorld()
    const p = world.player!
    // 放在格中（不在边界）：否则首拍前移 1px 就会跨格，断言依赖亚像素位置。
    p.y = 20 * CELL + 8
    const controller = new GoalController(world, { replanEvery: 30 })
    const sim = new Simulation(world, controller)
    controller.setGoals([{ type: GOAL_NAVIGATE, targetKind: 1, cell: cellIndex(10, 10) }])
    sim.tick()
    controller.endFrame()
    expect(controller.stats.replans).toBe(1)
    // 2026-12-10 站位选择：路径终点可能是「覆盖目标格」的 4 个左上角之一（不一定是目标格本身），
    // 所以只钉「偏离后步数 +1」这个契约，不再钉曼哈顿绝对值。
    const steps = controller.plannedSteps
    expect(steps).toBeGreaterThan(0)
    // 模拟 dodge / 冰面滑移把坦克横向挪一格（不经过路径首步）。
    p.x -= CELL
    sim.tick()
    controller.endFrame()
    expect(controller.stats.replans).toBe(2) // 偏离 ⇒ 立即重算
    expect(controller.plannedSteps).toBe(steps + 1) // 从 (2,20) 重新出发，不是旧路径少一步
  })

  it('⑤ 交火站定：正前方有敌 + 这一发还在冷却 ⇒ 停步等；关开关照常走', () => {
    // 注意：不要 `endFrame()` 之后再读 —— 那会让 `getMoveDirection()` 重算一次
    // （第二拍冷却已是 48，站定条件不再成立），读到的就不是本拍真正发出去的值。
    const mk = (holdFire: boolean): { dir: string | null; fire: boolean } => {
      const world = makeWorld()
      const p = world.player!
      // 冷却 250ms（15 拍）且刚开过火 ⇒ `cdLeft = 15 ≤ HOLD_FIRE_MAX_TICKS`。
      p.nextFireInterval = 250
      p.lastFire = 0
      placeEnemy(world, 7, 20) // 正前方 3 格，与玩家同一行（横向偏差 0）
      const controller = new GoalController(world, { replanEvery: 30, holdFire })
      const sim = new Simulation(world, controller)
      controller.setGoals([{ type: GOAL_NAVIGATE, targetKind: 1, cell: cellIndex(22, 20) }])
      sim.tick()
      return { dir: controller.getMoveDirection(), fire: controller.isFiring() }
    }
    const on = mk(true)
    expect(on.dir).toBe(null) // 站定：等这一发的冷却，不迈这一步
    const off = mk(false)
    expect(off.dir).not.toBe(null) // 缺省行为不变（旧路径照常走）
  })

  it('④ 源码不依赖 God 链（无 ai/god、无 GodAIInput）', () => {
    // 递归扫描 src/ai/rule/**/*.ts（plan/rule-ai-module-refactor.plan.md G3）：P6 归位后
    // 实现住 exec/ 等子目录，只读顶层 controller.ts 会静默漏检。dodge-l0 有独立白名单测试。
    const dir = join(import.meta.dir, '..', '..', 'src', 'ai', 'rule')
    const walk = (d: string, out: string[] = []): string[] => {
      for (const ent of readdirSync(d, { withFileTypes: true })) {
        const full = join(d, ent.name)
        if (ent.isDirectory()) walk(full, out)
        else if (ent.name.endsWith('.ts')) out.push(full)
      }
      return out
    }
    for (const full of walk(dir)) {
      if (full.endsWith('dodge-l0.ts')) continue
      const src = readFileSync(full, 'utf8')
      // 只判 import 与调用面：注释里为了解释「为什么不用旧版」会提到这些名字。
      expect(/from\s+'[^']*ai\/god/.test(src), `${full} import ai/god`).toBe(false)
      const stripped = src.replace(/\/\*[\s\S]*?\*\//g, '').replace(/\/\/.*$/gm, '')
      expect(/\bGodAIInput\b/.test(stripped), `${full} 含 GodAIInput`).toBe(false)
      expect(src.includes('Math.random'), `${full} 含 Math.random`).toBe(false)
    }
  })
})
