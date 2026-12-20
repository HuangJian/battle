/**
 * g101-t2000-rule-takeoff 0:02 的确定性回归（2026-12-20 用户口径）：
 *   地图上有高优先级道具时，只要赶路捡道具时间 < 敌人可能击毁基地时间，
 *   都应优先捡该道具（player 不应西向回头去处理南下转直击敌车）。
 */
import { describe, expect, it } from 'bun:test'
import { BASE_POS, CELL, GRID } from '../../src/constants'
import type { PowerUp, StageData } from '../../src/types'
import type { World } from '../../src/game/World'
import { clearArena, placeEnemy, seedWorld } from '../helpers'
import { GoalController } from '../../src/ai/rule'
import { inferGoals } from '../../src/ai/rule/auto-goal'
import {
  enemyBaseKillTicks,
  highPriorityPickupBeforeBaseBreak,
} from '../../src/ai/rule/goal-pickup'
import { GOAL_DEFEND, GOAL_HUNT, GOAL_PICKUP } from '../../src/ai/rule/types'

function arena(): StageData {
  const tiles: string[] = []
  for (let r = 0; r < GRID; r++) tiles.push('.'.repeat(GRID))
  return { id: 99101, name: 'g101 fixes arena', tiles, enemies: ['basic'] }
}

function makeWorld(baseHp = 120): World {
  const world = seedWorld(101)
  world.state = 'playing'
  world.loadStageData(arena(), 0)
  clearArena(world)
  world.spawnQueue = []
  world.tanks = []
  world.enemiesSpawned = 0
  world.enemiesTotal = 99
  world.enemiesRemaining = 99
  world.baseMaxHp = 120
  world.baseHp = baseHp
  const p = world.player!
  p.spawnTimer = 0
  p.shieldTimer = 0
  // g101 0:02 接管点：玩家中心格 (12,13)，朝左（刚在东进/回头边界）。
  p.x = 186.1
  p.y = 12 * CELL
  p.dir = 'left'
  p.lastFire = -1_000_000
  p.lastTurnMs = -1_000_000
  return world
}

function addItem(w: World, col: number, row: number, type: PowerUp['type']): PowerUp {
  const pu: PowerUp = {
    id: 9001,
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

describe('g101 0:02 高优先级道具赛跑：赶路 < 敌拆家 ⇒ 优先捡', () => {
  it('基地列南下 armor 在顶行、freeze 在东边 10 格且路径被火线覆盖 ⇒ 仍然 PICKUP priority=1 先于 DEFEND', () => {
    const w = makeWorld(120)
    // 敌车在基地列 (col13) 从顶行南下直击基地（lane=base）。
    placeEnemy(w, BASE_POS.col, 0, 'armor', 'down')
    addItem(w, 22, 13, 'freeze')
    // 玩家中心 (12,13) 到 freeze 的最近可达顶点: (21,12)，10 步。
    const kill = enemyBaseKillTicks(w)
    const race = highPriorityPickupBeforeBaseBreak(w, w.player!)
    expect(kill).toBeGreaterThan(0)
    expect(Number.isFinite(kill)).toBe(true)
    expect(race?.type).toBe('freeze')
    expect(race?.cell).toBe(12 * 25 + 21)
    const goals = inferGoals(w)
    expect(goals.map((g) => g.type)).toEqual([GOAL_PICKUP, GOAL_DEFEND, GOAL_HUNT])
    expect(goals[0]!.priority).toBe(1)
    expect(goals[0]!.cell).toBe(12 * 25 + 21)
    const ctl = new GoalController(w)
    ctl.setGoals(goals)
    expect(ctl.activeGoal?.type).toBe(GOAL_PICKUP)
  })

  it('敌车更近（拆家时间 < 赶路时间）⇒ 不触发赛跑拾取（仍先守家）', () => {
    const w = makeWorld(120)
    // armor 已到 row8，直击基地约 94 拍 < 玩家赶去 freeze 的 ~153 拍。
    placeEnemy(w, BASE_POS.col, 8, 'armor', 'down')
    addItem(w, 22, 13, 'freeze')
    const kill = enemyBaseKillTicks(w)
    const race = highPriorityPickupBeforeBaseBreak(w, w.player!)
    expect(kill).toBeGreaterThan(0)
    expect(kill).toBeLessThan(140)
    expect(race).toBeNull()
    const goals = inferGoals(w)
    expect(goals.some((g) => g.type === GOAL_PICKUP)).toBe(false)
    expect(goals.map((g) => g.type)).toEqual([GOAL_DEFEND, GOAL_HUNT])
  })

  it('中价值道具（star）不参与赛跑优先：主 HUNT 仍指向南下敌车', () => {
    const w = makeWorld(120)
    const e = placeEnemy(w, BASE_POS.col, 0, 'armor', 'down')
    addItem(w, 22, 13, 'star')
    expect(highPriorityPickupBeforeBaseBreak(w, w.player!)).toBeNull()
    const goals = inferGoals(w)
    expect(goals.find((g) => g.type === GOAL_HUNT)?.trackId).toBe(e.id)
  })
})
