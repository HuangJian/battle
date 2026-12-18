/**
 * g0-t2000-rule-takeoff 复现用例（2026-12-17）：
 *   最右侧敌车（中心列 25、中心行 11）一开始南下、该列一路到底无钢且底行可直击基地/环墙时，
 *   必须成为主 HUNT 目标，压过其它无基地威胁的目标（含终局期全敌 HUNT 排序）；
 *   同时地图最北端（行 3）的朝下车仍受剂量门约束，不得抢主目标。
 */
import { describe, expect, it } from 'bun:test'
import { GRID } from '../../src/constants'
import type { StageData } from '../../src/types'
import { World } from '../../src/game/World'
import { clearArena, placeEnemy, positionPlayer, seedWorld } from '../helpers'
import { inferGoals } from '../../src/ai/rule/auto-goal'
import { downLaneFiringThreat, southLanePriorityThreat } from '../../src/ai/rule/defend-threat'
import { GOAL_HUNT, GoalController } from '../../src/ai/rule'
import { Simulation } from '../../src/game/Simulation'
import { southLaneInterceptCell } from '../../src/ai/rule/predict'
import { walkDistField } from '../../src/ai/rule/core/distance-field'
import { tankCell } from '../../src/ai/rule/grid'

function arena(): StageData {
  const tiles: string[] = []
  for (let r = 0; r < GRID; r++) tiles.push('.'.repeat(GRID))
  return { id: 9920, name: 'g0 south hunt arena', tiles, enemies: ['basic'] }
}

function makeWorld(enemiesRemaining: number): World {
  const world = seedWorld(20)
  world.state = 'playing'
  world.loadStageData(arena(), 0)
  clearArena(world)
  world.spawnQueue = []
  world.tanks = []
  world.enemiesSpawned = 0
  world.enemiesTotal = 99
  world.enemiesRemaining = enemiesRemaining
  world.player!.spawnTimer = 0
  world.player!.shieldTimer = 0
  return world
}

function primaryHunt(world: World) {
  const goals = inferGoals(world, { pickupRadius: 0, ringDanger: -1 })
  return goals.find((g) => g.type === GOAL_HUNT)
}

describe('g0 rightmost southbound enemy priority', () => {
  it('终局期（剩余敌 ≤3）：最右列南下车主 HUNT 压过威胁分更低的无威胁目标', () => {
    const w = makeWorld(3)
    positionPlayer(w, 2, 18, 'up')
    const south = placeEnemy(w, 24, 10, 'armor', 'down') // 中心 (25,11)，与 g0 k=306 同格
    placeEnemy(w, 4, 8, 'basic', 'right') // 中心 (5,9)，威胁分更低但无基地威胁
    expect(downLaneFiringThreat(w, south)).toBe(true)
    expect(primaryHunt(w)?.trackId).toBe(south.id)
    expect(primaryHunt(w)?.defend).toBeUndefined()
  })

  it('普通期（剩余敌 >3）：最右列南下车同样是主 HUNT', () => {
    const w = makeWorld(10)
    positionPlayer(w, 2, 18, 'up')
    const south = placeEnemy(w, 24, 10, 'armor', 'down')
    placeEnemy(w, 4, 8, 'basic', 'right')
    expect(downLaneFiringThreat(w, south)).toBe(true)
    expect(primaryHunt(w)?.trackId).toBe(south.id)
    expect(primaryHunt(w)?.defend).toBeUndefined()
  })

  it('剂量门：地图最北端（中心行 3）的朝下远车不得抢主目标', () => {
    const w = makeWorld(3)
    positionPlayer(w, 2, 18, 'up')
    const north = placeEnemy(w, 24, 2, 'armor', 'down') // 中心 (25,3)
    const decoy = placeEnemy(w, 4, 8, 'basic', 'right')
    expect(downLaneFiringThreat(w, north)).toBe(true)
    expect(primaryHunt(w)?.trackId).toBe(decoy.id)
  })

  it('任意列：下半区非贴边列（中心列 4）的朝下车同样是主 HUNT', () => {
    const w = makeWorld(10)
    positionPlayer(w, 2, 18, 'up')
    const inner = placeEnemy(w, 3, 12, 'armor', 'down') // 中心 (4,13)，非贴边
    placeEnemy(w, 9, 10, 'basic', 'right') // 中心 (10,11)，无基地威胁
    expect(downLaneFiringThreat(w, inner)).toBe(true)
    expect(primaryHunt(w)?.trackId).toBe(inner.id)
    expect(primaryHunt(w)?.defend).toBeUndefined()
  })

  it('南下拦截格：按位置/速度选可达的预测拦截位，不追敌车当前格', () => {
    const w = makeWorld(10)
    positionPlayer(w, 2, 18, 'up')
    const south = placeEnemy(w, 24, 10, 'armor', 'down')
    const cell = southLaneInterceptCell(w, w.player!, south)
    expect(cell).not.toBeNull()
    const pc = tankCell(w.player!)
    const walk = walkDistField(w.tileMap, pc, 24)
    expect(walk[cell!.row * 25 + cell!.col]).toBeGreaterThanOrEqual(0)
    expect(cell!.col === 24 && cell!.row === 10).toBe(false)
  })

  it('追击南下直射敌车时不转头打别的敌人（只允许朝向前方顺手开火）', () => {
    const w = makeWorld(10)
    positionPlayer(w, 4, 14, 'right')
    const p = w.player!
    p.nextFireInterval = 800
    p.lastFire = -9999 // 冷却已好：旧逻辑会立刻转头向上打 decoy
    p.lastTurnMs = -1_000_000
    const south = placeEnemy(w, 20, 10, 'armor', 'down')
    const decoy = placeEnemy(w, 4, 8, 'armor', 'down') // 正上方同列，非南下优先（中心行 9）
    expect(southLanePriorityThreat(w, south)).toBe(true)
    expect(southLanePriorityThreat(w, decoy)).toBe(false)
    expect(primaryHunt(w)?.trackId).toBe(south.id)
    const goals = inferGoals(w, { pickupRadius: 0, ringDanger: -1 })
    const ctl = new GoalController(w, { replanEvery: 30 })
    ctl.setGoals(goals)
    const sim = new Simulation(w, ctl)
    let turnedUp = false
    for (let i = 0; i < 20; i++) {
      sim.tick()
      ctl.endFrame()
      if (w.player!.dir === 'up') turnedUp = true
    }
    expect(turnedUp).toBe(false)
    expect(w.bullets.some((b) => b.isPlayer && b.dir === 'up')).toBe(false)
  })
})
