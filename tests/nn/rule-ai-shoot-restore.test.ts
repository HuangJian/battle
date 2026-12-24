/**
 * rule-ai-shoot-restore.test.ts — Rule AI 位置型 SHOOT 能力修复的机制/策略回归（2026-12-24）。
 *
 * 对应用户三问：① 开局北向 SHOOT 预占站位；② PICKUP / HUNT 后基地无威胁时再次找到 SHOOT 位；
 * ③ 敌车重心移动后换位继续 SHOOT。以及支撑它们的两条执行器硬契约：
 * 位置型 `GOAL_SHOOT(targetKind:1)` 未到位时会沿路径走过去（不原地站死），
 * 到位站定时不会被 240 拍「零位移零凿砖」进展看门狗当卡死弹槽。
 */
import { describe, expect, it } from 'bun:test'
import { Simulation } from '../../src/game/Simulation'
import type { World } from '../../src/game/World'
import { BASE_POS, CELL, GRID } from '../../src/constants'
import type { PowerUp, StageData } from '../../src/types'
import { inferGoals } from '../../src/ai/rule/auto-goal'
import { GoalController } from '../../src/ai/rule'
import { PANEL_EXECUTOR_OPTIONS, PANEL_GOAL_OPTIONS } from '../../src/ai/rule/panel'
import { tankCell } from '../../src/ai/rule/core/grid'
import { northLaneKind } from '../../src/ai/rule/core/goal-geom'
import { expectAtCell } from '../../src/ai/rule/predict/stance-eval'
import { defendThreats } from '../../src/ai/rule/goals/defend-threat'
import { baseThreatTank } from '../../src/ai/rule/goals/goal-base-alert'
import { GOAL_HUNT, GOAL_PICKUP, GOAL_SHOOT, type GoalTokenLike } from '../../src/ai/rule/types'
import { clearArena, placeEnemy, positionPlayer, seedWorld } from '../helpers'
import { GoalFeed } from '../../src/ai/rule/exec/goal-feed'

function arena(): StageData {
  const tiles: string[] = []
  for (let r = 0; r < GRID; r++) tiles.push('.'.repeat(GRID))
  return { id: 9977, name: 'shoot restore arena', tiles, enemies: ['basic'] }
}

/** 空地竞技场 + 完整基地环墙（避免无墙裸奔把远处车全判成 DEFEND）+ 基地满血 + 非终局敌数。 */
function makeWorld(): World {
  const world = seedWorld(42)
  world.state = 'playing'
  world.loadStageData(arena(), 0)
  clearArena(world)
  // 经典 8 块环墙：col 11/14 的 row 23..25 + row 23 的 col 12/13
  for (const r of [23, 24, 25]) {
    world.tileMap.grid[r]![BASE_POS.col - 1] = 'brick'
    world.tileMap.grid[r]![BASE_POS.col + 2] = 'brick'
  }
  world.tileMap.grid[23]![BASE_POS.col] = 'brick'
  world.tileMap.grid[23]![BASE_POS.col + 1] = 'brick'
  world.spawnQueue = []
  world.tanks = []
  world.enemiesTotal = 20
  world.enemiesRemaining = 20
  world.enemiesSpawned = 0
  world.freezeTimer = 0
  world.baseMaxHp = 120
  world.baseHp = 120
  const p = world.player!
  p.spawnTimer = 0
  p.shieldTimer = 0
  p.hp = p.maxHp
  positionPlayer(world, 12, 20, 'up')
  world.tileMap.rebuildBaseCache()
  return world
}

function putItem(w: World, col: number, row: number, type: PowerUp['type'], id = 9001): PowerUp {
  const pu: PowerUp = {
    id,
    type,
    x: col * CELL,
    y: row * CELL,
    w: CELL,
    h: CELL,
    alive: true,
    blinkTimer: 0,
    lifeTimer: 0,
  }
  w.addPowerUp(pu)
  return pu
}

function spatialShoots(goals: readonly GoalTokenLike[]): GoalTokenLike[] {
  return goals.filter((g) => g.type === GOAL_SHOOT && (g.targetKind ?? 1) === 1)
}

describe('Rule AI 位置型 SHOOT 恢复（机制与策略契约）', () => {
  it('Q1 开局预占：开局 <600 拍、当前脚下火线无车，附近北向走廊好位存在 ⇒ 输出位置型 GOAL_SHOOT（PANEL 自跑）', () => {
    const w = makeWorld()
    w.frame = 300
    // 玩家站在 col 12/13，北向 row 14 有钢墙挡死 ⇒ 脚下格 northLaneKind = steel、当前火线无车。
    for (let c = 11; c <= 14; c++) w.tileMap.grid[14]![c] = 'steel'
    // 左侧 col 6/7 是一条从顶到底畅通的北向走廊（覆盖出生点 col 6 横向走廊），顶部有 3 辆敌车横走。
    placeEnemy(w, 6, 4, 'basic', 'right')
    placeEnemy(w, 5, 2, 'basic', 'right')
    placeEnemy(w, 8, 5, 'basic', 'left')
    positionPlayer(w, 12, 19, 'right')
    w.tileMap.rebuildBaseCache()

    // 夹具非空断言：基地无威胁、玩家脚下格北向被钢挡，左侧走廊位预期达标
    expect(baseThreatTank(w)).toBeNull()
    expect(defendThreats(w).length).toBe(0)
    const hereNorth = northLaneKind(w, tankCell(w.player!).col, tankCell(w.player!).row)
    expect(hereNorth).toBe('steel')
    expect(expectAtCell(w, w.player!, w.allTanks, 6, 18, 240)).toBeGreaterThanOrEqual(0.9)

    const goals = inferGoals(w, { ...PANEL_GOAL_OPTIONS })
    const pos = spatialShoots(goals)
    expect(pos.length).toBeGreaterThan(0)
    expect(pos[0]!.cell).toBeGreaterThanOrEqual(0)

    // 正例对照：清掉环墙顶砖放一辆裸奔直击基地的车 ⇒ 绝不站 SHOOT，转 HUNT/DEFEND。
    w.tileMap.grid[23]![12] = 'empty'
    w.tileMap.rebuildBaseCache()
    placeEnemy(w, 12, 22, 'basic', 'down')
    expect(baseThreatTank(w)).not.toBeNull()
    const threatGoals = inferGoals(w, { ...PANEL_GOAL_OPTIONS })
    expect(spatialShoots(threatGoals)).toHaveLength(0)
  })

  it('执行器契约：位置型 GOAL_SHOOT 目标格不在脚下 ⇒ 执行器沿路径开到该格并站住（不原地 HOLD）', () => {
    const w = makeWorld()
    placeEnemy(w, 22, 2, 'basic', 'left')
    positionPlayer(w, 12, 20, 'up')
    w.tileMap.rebuildBaseCache()
    const targetCell = 5 + 25 * 12
    const ctl = new GoalController(w, { ...PANEL_EXECUTOR_OPTIONS })
    const sim = new Simulation(w, ctl)
    ctl.setGoals([{ type: GOAL_SHOOT, targetKind: 1, cell: targetCell }])
    for (let i = 0; i < 360; i++) {
      if (w.state !== 'playing') break
      sim.tick()
      ctl.endFrame()
    }
    const tc = tankCell(w.player!)
    const inFootprint = 5 >= tc.col && 5 <= tc.col + 1 && 12 >= tc.row && 12 <= tc.row + 1
    expect(inFootprint).toBe(true)
    expect(ctl.activeGoal?.type).toBe(GOAL_SHOOT)
  })

  it('执行器契约：位置型 SHOOT 连续站定 500 拍（无火线/无凿砖/无重注入）不被进展看门狗弹槽', () => {
    const w = makeWorld()
    positionPlayer(w, 3, 18, 'up')
    // 2×2 车体紧贴四向钢墙（row17/20、col2/5），任何方向 1px 都走不了、四向射线全断。
    for (let c = 2; c <= 5; c++) {
      w.tileMap.grid[17]![c] = 'steel'
      w.tileMap.grid[20]![c] = 'steel'
    }
    for (let r = 17; r <= 20; r++) {
      w.tileMap.grid[r]![2] = 'steel'
      w.tileMap.grid[r]![5] = 'steel'
    }
    placeEnemy(w, 20, 3, 'basic', 'left')
    w.tileMap.rebuildBaseCache()

    const cell = 3 + 25 * 18
    const ctl = new GoalController(w, { ...PANEL_EXECUTOR_OPTIONS })
    const sim = new Simulation(w, ctl)
    ctl.setGoals([{ type: GOAL_SHOOT, targetKind: 1, cell }])
    // 看门狗第 1 个 240 拍窗口只记 watchCell 采样，第 2 个窗口（t=480）才判零进展 ⇒ 跑满 500 拍。
    for (let i = 0; i < 500; i++) {
      sim.tick()
      ctl.endFrame()
    }
    expect(ctl.stats.unreachable).toBe(0)
    expect(ctl.activeGoal?.type).toBe(GOAL_SHOOT)
  })

  it('Q3 换位：原位预期枯竭且无当前火线，邻近走廊有高预期位 ⇒ 转移到新 SHOOT 格继续据守，不退 HUNT/不死站旧位', () => {
    const w = makeWorld()
    positionPlayer(w, 3, 18, 'up')
    // 用钢墙把旧位 (3,18) 的北向弹带截断在 row16：其火线种子最近只到 (3,17)，
    // 敌车 (8,4) 到该种子的走格距离 ≥ 5+13=18 格（远超 120 拍窗口的 7 格 BFS 上限）⇒ 旧位预期 0。
    w.tileMap.grid[16]![3] = 'steel'
    w.tileMap.grid[16]![4] = 'steel'
    // col 8 北向走廊上方有两辆活动敌车（朝左/右横走，不朝南压家），它们在候选位 (8,16) 的北向火线里。
    placeEnemy(w, 8, 4, 'basic', 'right')
    placeEnemy(w, 8, 6, 'basic', 'left')
    w.tileMap.rebuildBaseCache()

    const oldCell = 3 + 25 * 18
    const opts = {
      ...PANEL_GOAL_OPTIONS,
      shootHoldHorizon: 120,
      shootLowConfirmTicks: 0,
      shootRelocateWalk: 8,
    }
    const oldExpect = expectAtCell(w, w.player!, w.allTanks, 3, 18, opts.shootHoldHorizon)
    const newExpect = expectAtCell(w, w.player!, w.allTanks, 8, 16, opts.shootHoldHorizon)
    expect(oldExpect).toBeLessThan(0.5)
    expect(newExpect).toBeGreaterThanOrEqual(1)
    expect(baseThreatTank(w)).toBeNull()
    expect(defendThreats(w).length).toBe(0)

    const prev: GoalTokenLike[] = [
      {
        type: GOAL_SHOOT,
        targetKind: 1,
        cell: oldCell,
        untilFrame: w.frame + 600,
        stanceSince: w.frame - 300,
      },
    ]
    const goals = inferGoals(w, { ...opts, prev })
    const pos = spatialShoots(goals)
    expect(pos.length).toBeGreaterThan(0)
    const gc = pos[0]!.cell!
    const ncol = gc % 25
    const nrow = (gc / 25) | 0
    expect(nrow * 25 + ncol).not.toBe(oldCell)
    expect(
      expectAtCell(w, w.player!, w.allTanks, ncol, nrow, opts.shootHoldHorizon),
    ).toBeGreaterThan(oldExpect)

    // 正例对照：原位当前就有火线（同一行右方敌车朝右、不压我炮口）⇒ 保持原 cell 不动。
    const w2 = makeWorld()
    positionPlayer(w2, 4, 14, 'up')
    placeEnemy(w2, 9, 14, 'basic', 'right')
    w2.tileMap.rebuildBaseCache()
    const c2 = 4 + 25 * 14
    const holdGoals = inferGoals(w2, {
      ...opts,
      prev: [{ type: GOAL_SHOOT, targetKind: 1, cell: c2, untilFrame: w2.frame + 600 }],
    })
    const hp = spatialShoots(holdGoals)
    expect(hp.length).toBe(1)
    expect(hp[0]!.cell).toBe(c2)
  })

  it('Q2a PICKUP 后回原位/就近择位：偏离原位 2 格且道具已捡完 ⇒ 仍续 SHOOT，不罚全局冷却', () => {
    const w = makeWorld()
    positionPlayer(w, 8, 17, 'up')
    placeEnemy(w, 6, 5, 'basic', 'right')
    placeEnemy(w, 7, 3, 'basic', 'left')
    w.tileMap.rebuildBaseCache()
    expect(baseThreatTank(w)).toBeNull()
    expect(defendThreats(w).length).toBe(0)

    const homeCell = 6 + 25 * 16
    const prev: GoalTokenLike[] = [
      { type: GOAL_PICKUP, targetKind: 1, slot: 0, cell: 7 + 25 * 17, priority: 1 },
      { type: GOAL_SHOOT, targetKind: 1, slot: 0, cell: homeCell, untilFrame: w.frame + 240 },
    ]
    const goals = inferGoals(w, { ...PANEL_GOAL_OPTIONS, prev })
    const pos = spatialShoots(goals)
    expect(pos.length).toBeGreaterThan(0)
    const coolHunt = goals.find((g) => g.type === GOAL_HUNT && (g.untilFrame ?? 0) > w.frame)
    expect(coolHunt).toBeUndefined()

    // 正例对照：基地出现威胁时不得继续站 SHOOT
    w.tileMap.grid[23]![12] = 'empty'
    w.tileMap.rebuildBaseCache()
    placeEnemy(w, 12, 22, 'basic', 'down')
    const threatGoals = inferGoals(w, { ...PANEL_GOAL_OPTIONS, prev })
    expect(spatialShoots(threatGoals)).toHaveLength(0)
  })

  it('Q2b 切出契约③：普通低价值道具（非 freeze/bomb/fence）不得把 SHOOT 打断成纯 HUNT + 冷却', () => {
    const w = makeWorld()
    positionPlayer(w, 6, 18, 'up')
    placeEnemy(w, 6, 9, 'basic', 'right')
    w.tileMap.grid[20]![12] = 'brick'
    w.tileMap.grid[20]![13] = 'brick'
    const spotCell = 6 + 25 * 18
    putItem(w, 5, 19, 'shield')
    w.tileMap.rebuildBaseCache()

    const prev: GoalTokenLike[] = [
      { type: GOAL_SHOOT, targetKind: 1, cell: spotCell, untilFrame: w.frame + 300 },
    ]
    const goals = inferGoals(w, {
      ...PANEL_GOAL_OPTIONS,
      shootStaleTicks: 0,
      pickupValueBonus: 0,
      prev,
    })
    expect(spatialShoots(goals).length).toBeGreaterThan(0)
  })

  it('执行器契约：planner 精确据守 SHOOT 面对北向隔砖走廊、车头朝死墙时，会转向北并凿砖开火而非 0 开火哑站', () => {
    const w = makeWorld()
    positionPlayer(w, 6, 18, 'down')
    // 正北 row 16 两格砖墙（隔砖走廊，可凿穿）；左右下三向用钢墙封死（不朝南/侧乱打）。
    w.tileMap.grid[16]![6] = 'brick'
    w.tileMap.grid[16]![7] = 'brick'
    for (let c = 3; c <= 9; c++) w.tileMap.grid[21]![c] = 'steel'
    for (let r = 16; r <= 21; r++) {
      w.tileMap.grid[r]![3] = 'steel'
      w.tileMap.grid[r]![9] = 'steel'
    }
    // 砖墙上方有敌车（col 6 行 8，横向游走）：凿穿砖墙即可形成北向打击走廊。
    placeEnemy(w, 6, 8, 'basic', 'right')
    w.tileMap.rebuildBaseCache()

    const ctl = new GoalController(w, { ...PANEL_EXECUTOR_OPTIONS })
    const sim = new Simulation(w, ctl)
    ctl.setGoals([{ type: GOAL_SHOOT, targetKind: 1, cell: 6 + 25 * 18, exactCell: true }])
    for (let i = 0; i < 160; i++) {
      sim.tick()
      ctl.endFrame()
    }
    expect(w.fireDone).toBeGreaterThan(0)
    expect(w.tileMap.grid[16]![6] !== 'brick' || w.tileMap.grid[16]![7] !== 'brick').toBe(true)
  })

  it('GoalFeed 契约：上次开火帧从开局起跟踪（非 -1），无开火达到 stale 阈值时到期退出原 SHOOT', () => {
    const w = makeWorld()
    positionPlayer(w, 6, 18, 'up')
    // 紧钢盒：玩家走不了也打不出去一发子弹（w.fireDone 全程为 0）；盒外远处放敌车保基地无威胁。
    for (let c = 5; c <= 8; c++) {
      w.tileMap.grid[17]![c] = 'steel'
      w.tileMap.grid[20]![c] = 'steel'
    }
    for (let r = 17; r <= 20; r++) {
      w.tileMap.grid[r]![5] = 'steel'
      w.tileMap.grid[r]![8] = 'steel'
    }
    placeEnemy(w, 20, 4, 'basic', 'up')
    w.tileMap.rebuildBaseCache()
    w.enemiesRemaining = 20

    const ctl = new GoalController(w, { ...PANEL_EXECUTOR_OPTIONS })
    const feed = new GoalFeed()
    const sim = new Simulation(w, ctl)
    const opts = {
      ...PANEL_GOAL_OPTIONS,
      shootHoldMin: 0, // 只要没枪就打满窗纸面 expectOk，隔离 stale 门
      shootPickMinExpect: 0,
      shootExpectMin: 0,
      shootPickMinScore: -100,
      shootStaleTicks: 100,
      shootStaleByHit: false, // 按上次开火帧 lastShotFrame 判 stale
      shootGraceTicks: 0, // 隔离宽限期，专测 stale 门到期
    }
    let sawShoot = false
    for (let i = 0; i < 160; i++) {
      feed.step(w, ctl, 12, opts)
      sim.tick()
      ctl.endFrame()
      if (ctl.activeGoal?.type === GOAL_SHOOT) sawShoot = true
    }
    // 夹具前提：确实进入过 SHOOT 且一枪未发（否则测试是空过的）。
    expect(sawShoot).toBe(true)
    expect(w.fireDone).toBe(0)
    // 0 发子弹持续 160 拍（> stale 100 拍 + 12 拍周期）⇒ stale 门已触发退出/换位，不再保持同一个原 SHOOT 站定。
    const cur = ctl.activeGoal
    const stillSameShoot = cur?.type === GOAL_SHOOT
    expect(stillSameShoot).toBe(false)
  })
})
