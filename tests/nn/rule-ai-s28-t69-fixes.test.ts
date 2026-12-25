/**
 * s28-t69 录像三个问题的确定性回归（2026-12-22 用户口径）：
 *   ① 0:08 追击 southStrikeThreat 敌车：玩家落后且横向隔 ≤2 格 ⇒ 并道后背击。
 *   ② 0:41 冰冻期 hunt 顶部敌车：比较行/列对齐耗时；仅隔 1–2 砖墙可先对齐再拆砖清火线。
 *   ③ 1:00 向自家环墙/基地开火：移动中的敌车只在弹带边缘擦过，不能当作挡弹豁免。
 */
import { describe, expect, it } from 'bun:test'
import { CELL, GRID } from '../../src/constants'
import type { StageData } from '../../src/types'
import type { World } from '../../src/game/World'
import { Simulation } from '../../src/game/Simulation'
import { GoalController, GOAL_HUNT } from '../../src/ai/rule'
import { inferGoals } from '../../src/ai/rule/auto-goal'
import { matchKeyOf } from '../../src/ai/rule/goal-set'
import { southBackstabPlan, southStrikeThreat } from '../../src/ai/rule/goals/south-lane'
import { ownBaseBlocked } from '../../src/ai/rule/core/grid'
import { RING_CELLS } from '../../src/utils/base-ring'
import { clearArena, placeEnemy, seedWorld } from '../helpers'

function emptyArena(id: number, name: string): StageData {
  const tiles: string[] = []
  for (let r = 0; r < GRID; r++) tiles.push('.'.repeat(GRID))
  return { id, name, tiles, enemies: ['basic'] }
}

function makeEmptyWorld(seed: number, baseHp = 120): World {
  const w = seedWorld(seed)
  w.state = 'playing'
  w.loadStageData(emptyArena(9969, 's28-t69 arena'), 0)
  clearArena(w)
  w.spawnQueue = []
  w.tanks = []
  w.enemiesSpawned = 0
  w.enemiesTotal = 99
  w.enemiesRemaining = 99
  w.baseMaxHp = 120
  w.baseHp = baseHp
  const p = w.player!
  p.spawnTimer = 0
  p.shieldTimer = 0
  p.lastFire = -1_000_000
  p.lastTurnMs = -1_000_000
  p.speed = 1.1
  p.bulletSpeed = 4.2
  p.damage = 105
  p.nextFireInterval = 800
  return w
}

function baseArena(): StageData {
  const tiles: string[] = []
  for (let r = 0; r < GRID; r++) tiles.push('.'.repeat(GRID))
  tiles[24] = '.'.repeat(12) + 'EE' + '.'.repeat(12)
  tiles[25] = '.'.repeat(12) + 'EE' + '.'.repeat(12)
  tiles[23] = '.'.repeat(11) + 'bbbb' + '.'.repeat(11)
  for (const r of [23, 24, 25]) {
    tiles[r] = tiles[r]!.slice(0, 11) + 'b' + tiles[r]!.slice(12)
    tiles[r] = tiles[r]!.slice(0, 14) + 'b' + tiles[r]!.slice(15)
  }
  return { id: 99691, name: 's28-t69 base arena', tiles, enemies: ['basic'] }
}

function makeBaseWorld(): World {
  const w = seedWorld(696)
  w.state = 'playing'
  w.loadStageData(baseArena(), 0)
  clearArena(w)
  w.spawnQueue = []
  w.tanks = []
  w.enemiesSpawned = 0
  w.enemiesTotal = 99
  w.enemiesRemaining = 99
  w.baseMaxHp = 120
  w.baseHp = 120
  const p = w.player!
  p.spawnTimer = 0
  p.shieldTimer = 0
  p.lastFire = -1_000_000
  p.lastTurnMs = -1_000_000
  p.nextFireInterval = 800
  return w
}

function runTicks(w: World, ctl: GoalController, n: number): void {
  const sim = new Simulation(w, ctl)
  for (let i = 0; i < n; i++) {
    sim.tick()
    ctl.endFrame()
    for (const _e of w.consumeEvents()) {
      /* drain */
    }
    if (w.state !== 'playing') break
  }
}

describe('s28-t69 ① 0:08 落后并道背击', () => {
  it('玩家落后敌车且横向隔 2 列（footprint 差 3）⇒ southBackstabPlan 并道，选 south-backstab', () => {
    const w = makeEmptyWorld(69, 120)
    const p = w.player!
    w.frame = 0
    p.x = 11 * CELL
    p.y = 8.2 * CELL
    p.dir = 'down'
    const e = placeEnemy(w, 14, 9, 'basic', 'down')
    e.x = 14 * CELL
    e.y = 9.2 * CELL
    e.speed = 1.04
    e.vy = 1.04
    e.vx = 0
    e.hp = 145
    expect(southStrikeThreat(w, e)).toBe(true)
    const plan = southBackstabPlan(w, p, e)
    expect(plan).not.toBeNull()
    expect(plan!.col).toBe(14)
    const goals = inferGoals(w, { pickupRadius: 0, ringDanger: -1, shoot: false })
    expect(goals.some((g) => g.type === GOAL_HUNT && g.trackId === e.id)).toBe(true)
    const ctl = new GoalController(w, { replanEvery: 30 })
    ctl.setGoals(goals)
    ctl.chooseStance(p, e)
    const st = (ctl as unknown as { stanceSelector: { state: Record<string, unknown> } })
      .stanceSelector.state
    expect(st.lastStrategy).toBe('south-backstab')
  })

  it('身位不落后或横向超过 2 格 ⇒ 不触发背击并道', () => {
    const w = makeEmptyWorld(70, 120)
    const p = w.player!
    w.frame = 0
    const e = placeEnemy(w, 14, 9, 'basic', 'down')
    e.x = 14 * CELL
    e.y = 9.2 * CELL
    e.speed = 1.04
    e.vy = 1.04
    e.vx = 0
    e.hp = 145
    // 玩家在敌车南侧（超前）⇒ 不背击。
    p.x = 11 * CELL
    p.y = 10.5 * CELL
    expect(southBackstabPlan(w, p, e)).toBeNull()
    // 基地已受损时 3 列背击让位底行回防；同列 ≤2 的既有背击口径保留。
    p.x = 11 * CELL
    p.y = 8.2 * CELL
    w.baseHp = 70
    expect(southBackstabPlan(w, p, e)).toBeNull()
    p.x = 12 * CELL
    expect(southBackstabPlan(w, p, e)).not.toBeNull()
    // 横向差 4 列（footprint 间隔 >2）⇒ 不背击。
    p.x = 10 * CELL
    p.y = 8.2 * CELL
    expect(southBackstabPlan(w, p, e)).toBeNull()
  })
})

describe('s28-t69 ② 0:41 冰期对齐：列对齐 + 1 块砖优先于远距离北移', () => {
  it('列对齐只隔一块砖 ⇒ 选择近处列对齐位（不是顶部远格），拆砖后能打中目标', () => {
    const w = makeEmptyWorld(71, 120)
    const p = w.player!
    p.x = 16 * CELL
    p.y = 22 * CELL
    p.dir = 'up'
    const e = placeEnemy(w, 13, 1, 'basic', 'right')
    e.x = 223
    e.y = 16
    e.vx = 0
    e.vy = 0
    e.hp = 285
    // 复刻实际结构：col13,row3 钢墙封住左列；col15,row5 一块砖封住 col14/15 两条列对齐线。
    w.tileMap.grid[3]![12] = 'steel'
    w.tileMap.grid[3]![13] = 'steel'
    w.tileMap.grid[5]![15] = 'brick'
    w.tileMap.rebuildBaseCache()
    w.freezeTimer = 20_000
    const ctl = new GoalController(w, { replanEvery: 30 })
    const cell = ctl.chooseStance(p, e)
    const st = (ctl as unknown as { stanceSelector: { state: Record<string, unknown> } })
      .stanceSelector.state
    expect(st.lastStrategy).toBe('freeze')
    expect(cell).not.toBeNull()
    // 近处列对齐：row 必须仍在下半区，而不是走到顶部 (15,1)。
    expect(cell!.row).toBeGreaterThanOrEqual(18)
    expect(cell!.col).toBeGreaterThanOrEqual(12)
    expect(cell!.col).toBeLessThanOrEqual(15)

    const goals = inferGoals(w, { pickupRadius: 0, ringDanger: -1, shoot: false })
    expect(goals.some((g) => g.type === GOAL_HUNT && g.trackId === e.id)).toBe(true)
    ctl.setGoals(goals)
    runTicks(w, ctl, 360)
    expect(w.tileMap.grid[5]![15]).not.toBe('brick')
    expect(e.hp).toBeLessThan(285)
  })

  it('行对齐只隔砖墙且更快 ⇒ 选行对齐（同行近处）而不是绕去列对齐', () => {
    const w = makeEmptyWorld(72, 120)
    const p = w.player!
    p.x = 2 * CELL
    p.y = 10 * CELL
    p.dir = 'right'
    const e = placeEnemy(w, 14, 10, 'basic', 'down')
    e.x = 14 * CELL
    e.y = 10 * CELL
    e.vx = 0
    e.vy = 0
    e.hp = 285
    // 3 行高的砖墙封住同行所有可打到的行；玩家只需原地/近处对齐后拆一层砖。
    for (const r of [9, 10, 11]) {
      for (const c of [8, 9]) w.tileMap.grid[r]![c] = 'brick'
    }
    w.tileMap.rebuildBaseCache()
    w.freezeTimer = 20_000
    const ctl = new GoalController(w, { replanEvery: 30 })
    const cell = ctl.chooseStance(p, e)
    expect(cell).not.toBeNull()
    expect(cell!.col).toBeLessThanOrEqual(3)
    expect(cell!.row).toBeGreaterThanOrEqual(9)
    expect(cell!.row).toBeLessThanOrEqual(11)
  })
})

describe('s28-t69 ③ 1:00 绝不自伤环墙/基地', () => {
  it('移动敌车只擦弹带边缘（0.8px）不算挡弹豁免：ownBaseBlocked 仍为 true', () => {
    const w = makeBaseWorld()
    for (const c of RING_CELLS) w.tileMap.grid[c.row]![c.col] = 'brick'
    w.tileMap.rebuildBaseCache()
    const p = w.player!
    p.x = 176
    p.y = 158.9
    p.dir = 'down'
    expect(ownBaseBlocked(w, p, 'down')).toBe(true)
    const moving = placeEnemy(w, 9, 13, 'basic', 'right')
    moving.x = 157.8
    moving.y = 208
    moving.speed = 1.04
    moving.vx = 1.04
    moving.vy = 0
    moving.moving = true
    moving.spawnTimer = 0
    // 旧版：静止假设 + AABB 边缘重叠 0.8px ⇒ 误判敌车挡弹，允许朝环墙开火。
    expect(ownBaseBlocked(w, p, 'down')).toBe(true)
  })

  it('沿弹道方向移动的敌车仍算挡弹（守家底行追射不误禁）', () => {
    const w = makeBaseWorld()
    for (const c of RING_CELLS) w.tileMap.grid[c.row]![c.col] = 'brick'
    w.tileMap.rebuildBaseCache()
    const p = w.player!
    p.x = 18 * CELL
    p.y = 24 * CELL
    p.dir = 'left'
    expect(ownBaseBlocked(w, p, 'left')).toBe(true)
    const moving = placeEnemy(w, 16, 24, 'basic', 'right')
    moving.x = 16 * CELL
    moving.y = 24 * CELL
    moving.speed = 1.04
    moving.vx = 1.04
    moving.vy = 0
    moving.moving = true
    moving.spawnTimer = 0
    expect(ownBaseBlocked(w, p, 'left')).toBe(false)
  })

  it('控制器朝环墙/基地弹道且仅移动敌车擦边 ⇒ 本拍取消开火', () => {
    const w = makeBaseWorld()
    for (const c of RING_CELLS) w.tileMap.grid[c.row]![c.col] = 'brick'
    w.tileMap.rebuildBaseCache()
    const p = w.player!
    p.x = 176
    p.y = 158.9
    p.dir = 'down'
    const moving = placeEnemy(w, 9, 13, 'basic', 'right')
    moving.x = 157.8
    moving.y = 208
    moving.speed = 1.04
    moving.vx = 1.04
    moving.vy = 0
    moving.moving = true
    moving.spawnTimer = 0
    const ctl = new GoalController(w, { replanEvery: 30 })
    const tc = { col: 14, row: 15 }
    ctl.setGoals([
      {
        type: GOAL_HUNT,
        targetKind: 2,
        slot: 1,
        cell: Math.min(24, tc.col) + 25 * Math.min(24, tc.row),
        matchKey: matchKeyOf(moving.aiState?.level, false, tc.col, tc.row),
        trackId: moving.id,
      },
    ])
    const sim = new Simulation(w, ctl)
    sim.tick()
    ctl.endFrame()
    expect(ctl.isFiring()).toBe(false)
    expect(w.bullets.some((b) => b.alive && b.isPlayer && b.dir === 'down')).toBe(false)
  })
})
