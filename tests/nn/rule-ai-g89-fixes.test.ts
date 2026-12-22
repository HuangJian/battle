/**
 * g89-t2000-rule-takeoff 录像回归用例（2026-12-19）：
 *   · 已在飞的敌弹会直击基地（地形模拟到基地前无砖/钢/环墙）⇒ 玩家不得躲闪/提前规避，
 *     应移动到弹道前进路线上开枪对消；来不及对消就保持车身压线硬挡；
 *   · 非直击基地的普通敌弹仍按原口径规避（不回归）。
 */
import { describe, expect, it } from 'bun:test'
import { BASE_POS, CELL, GRID } from '../../src/constants'
import type { StageData } from '../../src/types'
import { Simulation } from '../../src/game/Simulation'
import { clearArena, makeBullet, placeEnemy, positionPlayer, seedWorld } from '../helpers'
import { GOAL_NAVIGATE, GoalController } from '../../src/ai/rule'
import { evadeDir, readyMuzzleDir } from '../../src/ai/rule/threat'

function arena(): StageData {
  const tiles: string[] = []
  for (let r = 0; r < GRID; r++) tiles.push('.'.repeat(GRID))
  return { id: 9989, name: 'g89 fixes arena', tiles, enemies: ['basic'] }
}

function makeWorld(): ReturnType<typeof seedWorld> {
  const world = seedWorld(89)
  world.state = 'playing'
  world.loadStageData(arena(), 0)
  clearArena(world)
  world.tileMap.rebuildBaseCache()
  world.spawnQueue = []
  world.tanks = []
  world.enemiesSpawned = 0
  world.enemiesTotal = 99
  world.enemiesRemaining = 99
  world.baseHp = 120
  world.baseMaxHp = 120
  const p = world.player!
  p.spawnTimer = 0
  p.shieldTimer = 0
  p.speed = 1.05
  p.nextFireInterval = 400
  p.lastFire = -1_000_000
  return world
}

function runTicks(ctl: GoalController, world: ReturnType<typeof seedWorld>, n: number): void {
  const sim = new Simulation(world, ctl)
  for (let i = 0; i < n; i++) {
    if (world.state !== 'playing') break
    sim.tick()
    ctl.endFrame()
  }
}

function setNavGoal(ctl: GoalController, col: number, row: number): void {
  ctl.setGoals([{ type: GOAL_NAVIGATE, targetKind: 1, slot: 0, cell: col + 25 * row }])
}

describe('g89 replay fixes', () => {
  it('在飞直击基地弹：目标在左侧也不向左跑，先移入弹道硬扛（对消来不及）', () => {
    const w = makeWorld()
    const p = w.player!
    positionPlayer(w, 10, 19, 'left')
    p.prevMoveDir = 'left'
    p.lastTurnMs = -1_000_000
    // 弹带 x=205..211（base 列 12/13 上方），从 y=200 以 4.4px/拍下落。
    w.bullets.push(makeBullet({ x: 205, y: 200, dir: 'down', speed: 4.4, allegiance: 'enemy' }))
    const ctl = new GoalController(w, {})
    setNavGoal(ctl, 2, 19)
    expect(ctl.getMoveDirection()).toBe('right')
    runTicks(ctl, w, 70)
    expect(w.baseHp).toBe(w.baseMaxHp)
  })

  it('在飞直击基地弹：提前移到对齐列开枪对消（不靠身体挨打）', () => {
    const w = makeWorld()
    const p = w.player!
    positionPlayer(w, 11, 21, 'left')
    p.prevMoveDir = 'left'
    p.lastTurnMs = -1_000_000
    const hp0 = p.hp
    w.bullets.push(makeBullet({ x: 205, y: 113, dir: 'down', speed: 4.4, allegiance: 'enemy' }))
    const ctl = new GoalController(w, {})
    setNavGoal(ctl, 2, 21)
    runTicks(ctl, w, 100)
    expect(w.baseHp).toBe(w.baseMaxHp)
    expect(p.hp).toBe(hp0)
    expect(w.fireDone).toBeGreaterThan(0)
  })

  it('不躲闪直击基地弹：evadeDir / readyMuzzleDir 不把玩家拉出基地弹道', () => {
    const w = makeWorld()
    const p = w.player!
    positionPlayer(w, 12, 21, 'up')
    w.bullets.push(makeBullet({ x: 205, y: 200, dir: 'down', speed: 4, allegiance: 'enemy' }))
    expect(evadeDir(w, p, { clearancePx: 32, minTicks: 6, maxCells: 12 })).toBeNull()

    const w2 = makeWorld()
    positionPlayer(w2, 12, 16, 'up')
    const e = placeEnemy(w2, 12, 12, 'basic', 'down')
    e.nextFireInterval = 800
    e.lastFire = -1_000_000
    expect(readyMuzzleDir(w2, w2.player!, { clearancePx: 32 })).toBeNull()
    Boolean(BASE_POS)
    Boolean(CELL)
  })

  it('非直击基地弹仍正常规避（不回归）', () => {
    const w = makeWorld()
    const p = w.player!
    positionPlayer(w, 3, 21, 'up')
    w.bullets.push(
      makeBullet({ x: 3 * CELL + 13, y: 200, dir: 'down', speed: 4, allegiance: 'enemy' }),
    )
    const d = evadeDir(w, p, { clearancePx: 32, minTicks: 6, maxCells: 12 })
    expect(d === 'left' || d === 'right').toBe(true)
  })
})
