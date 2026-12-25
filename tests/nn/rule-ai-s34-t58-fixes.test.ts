/**
 * hard-s34-base-l4-t58-seed43895748 t2161 回归（2026-12-23 用户口径）：
 * 底行横车在直击位，玩家与敌车错开一行（y=371.2 vs y=384）时，应先对齐弹道
 * （bottom-row-lane 的 `laneAlignDir`），不要用错位行转向西开火后又被北闪避带偏，
 * 让敌弹穿过打掉环墙 (11,25)；对齐后玩家车体/炮口与敌弹同带，可抵消炮弹护环墙/基地。
 */
import { describe, expect, it } from 'bun:test'
import { CELL, GRID } from '../../src/constants'
import type { StageData, Tank } from '../../src/types'
import type { World } from '../../src/game/World'
import { clearArena, placeEnemy, seedWorld } from '../helpers'
import { GoalController, GOAL_HUNT } from '../../src/ai/rule'
import { centerCell } from '../../src/ai/rule/core/grid'
import { matchKeyOf } from '../../src/ai/rule/goal-set'
import { drive } from '../../src/ai/rule/exec/drive'
import { predictHitTickAt } from '../../src/ai/rule/core/shot-model'

function arena(): StageData {
  const tiles: string[] = []
  for (let r = 0; r < GRID; r++) tiles.push('.'.repeat(GRID))
  return { id: 9958, name: 's34-t58 fixes arena', tiles, enemies: ['basic'] }
}

function makeWorld(seed = 43895748): World {
  const world = seedWorld(seed)
  world.state = 'playing'
  world.loadStageData(arena(), 0)
  clearArena(world)
  world.tileMap.rebuildBaseCache()
  world.spawnQueue = []
  world.tanks = []
  world.enemiesSpawned = 0
  world.enemiesTotal = 99
  world.enemiesRemaining = 99
  world.baseMaxHp = 120
  world.baseHp = 120
  const p = world.player!
  p.spawnTimer = 0
  p.shieldTimer = 0
  p.speed = 1.14
  p.bulletSpeed = 4.5
  p.damage = 105
  p.nextFireInterval = 816
  p.lastFire = -1_000_000
  p.lastTurnMs = -1_000_000
  return world
}

function huntToken(enemy: Tank, defend = false) {
  const c = centerCell(enemy)
  return {
    type: GOAL_HUNT,
    targetKind: 2,
    slot: 1,
    cell: Math.min(24, c.col) + 25 * Math.min(24, c.row),
    matchKey: matchKeyOf(enemy.aiState?.level, false, c.col, c.row),
    trackId: enemy.id,
    ...(defend ? { defend: true } : {}),
  }
}

describe('s34-t58 t2161 底行直击：玩家先对齐敌车弹道再开火', () => {
  it('y=371.2 错位行时：底行直击 stance 先下移对齐 y=384，不从错位行转左开火', () => {
    const w = makeWorld()
    const p = w.player!
    // 复刻 t2158 决策前：玩家 dir=down、y=371.2（turn snap 会到 368/row23）；
    // 敌车 206 fast 在底行 y=384 向右直击基地，环墙 (11,24)/(11,25) 在其弹道上。
    w.tileMap.grid[24]![11] = 'brick'
    w.tileMap.grid[25]![11] = 'brick'
    w.tileMap.rebuildBaseCache()
    p.x = 96
    p.y = 371.2
    p.dir = 'down'
    const e = placeEnemy(w, 0, 24, 'fast', 'right')
    e.x = 2.4
    e.y = 384
    e.speed = 1.2
    e.vx = 1.2
    e.vy = 0
    e.moving = true
    e.hp = 150
    // 复刻 t2158：敌车下一发还剩 ~180ms（≈11 拍，1..12 拍窗口内）。
    e.nextFireInterval = 816
    e.lastFire = -636
    // 旧行为：用错位 y=371.2 算左向有 frozen 解（6px 弹带擦到敌车上沿），于是转向左开火。
    expect(predictHitTickAt(w, p.x, p.y, p.w, p.h, p.bulletSpeed, e, 'left', true)).toBeGreaterThan(
      0,
    )
    const ctl = new GoalController(w)
    ctl.setGoals([huntToken(e, true)])
    expect(ctl.trackedId).toBe(e.id)
    ctl.stanceSelector.state.lastStrategy = 'bottom-row-lane'
    ctl.stanceCell = { col: 9, row: 24 }
    ctl.goalCell = { col: 9, row: 24 }
    ctl.path = ['down', 'down', 'right']
    ctl.replanTimer = 999
    ctl.lastCell = { col: Math.floor(p.x / CELL), row: Math.floor(p.y / CELL) }
    const out = drive(ctl, p)
    expect(out.dir).toBe('down')
    expect(ctl.moveDir).toBe('down')
    expect(ctl.firing).toBe(false)
    expect(ctl.fireAimDir).toBeNull()
  })

  it('对照：离边墙 >1 格的 fast 横车不在对齐窗口 ⇒ 保留错位侧射', () => {
    const w = makeWorld()
    const p = w.player!
    w.tileMap.grid[24]![11] = 'brick'
    w.tileMap.grid[25]![11] = 'brick'
    w.tileMap.rebuildBaseCache()
    p.x = 96
    p.y = 371.2
    p.dir = 'down'
    const e = placeEnemy(w, 2, 24, 'fast', 'right')
    e.x = 32
    e.y = 384
    e.speed = 1.2
    e.vx = 1.2
    e.vy = 0
    e.moving = true
    e.hp = 150
    e.nextFireInterval = 816
    e.lastFire = -636
    expect(predictHitTickAt(w, p.x, p.y, p.w, p.h, p.bulletSpeed, e, 'left', true)).toBeGreaterThan(
      0,
    )
    const ctl = new GoalController(w)
    ctl.setGoals([huntToken(e, true)])
    ctl.stanceSelector.state.lastStrategy = 'bottom-row-lane'
    ctl.stanceCell = { col: 9, row: 24 }
    ctl.goalCell = { col: 9, row: 24 }
    ctl.path = ['down']
    ctl.replanTimer = 999
    ctl.lastCell = { col: Math.floor(p.x / CELL), row: Math.floor(p.y / CELL) }
    drive(ctl, p)
    expect(ctl.moveDir).toBe('left')
    expect(ctl.firing).toBe(true)
    expect(ctl.fireAimDir).toBe('left')
  })

  it('已对齐 y=384 时：左向炮口带与敌车/敌弹同带，允许正常转左开火', () => {
    const w = makeWorld()
    const p = w.player!
    p.x = 96
    p.y = 384
    p.dir = 'down'
    const e = placeEnemy(w, 0, 24, 'fast', 'right')
    e.x = 2.4
    e.y = 384
    e.speed = 1.2
    e.vx = 1.2
    e.vy = 0
    e.moving = true
    e.hp = 150
    // 对齐后（y=384）左向 spawn 行与敌弹行一致（397..403）。
    expect(predictHitTickAt(w, p.x, p.y, p.w, p.h, p.bulletSpeed, e, 'left', true)).toBeGreaterThan(
      0,
    )
    const ctl = new GoalController(w)
    ctl.setGoals([huntToken(e, true)])
    ctl.stanceSelector.state.lastStrategy = 'bottom-row-lane'
    ctl.stanceCell = { col: 9, row: 24 }
    ctl.goalCell = { col: 9, row: 24 }
    ctl.path = ['right']
    ctl.replanTimer = 999
    ctl.lastCell = { col: Math.floor(p.x / CELL), row: Math.floor(p.y / CELL) }
    drive(ctl, p)
    expect(ctl.moveDir).toBe('left')
    expect(ctl.firing).toBe(true)
    expect(ctl.fireAimDir).toBe('left')
  })
})
