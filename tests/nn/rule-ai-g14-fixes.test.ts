/**
 * g14-t2500-rule-takeoff 录像回归（2026-12-21 用户口径）：
 *   中路无钢关卡，player 必须守好中路；特别是中路砖墙被击穿后，一旦有中路敌人
 *   可能纵向开火（朝下弹道直达基地），player 必须驻扎中路对枪/挡枪。
 *
 * 复现场景（回放 k≈701，11.7s）：armor 在 col12 row0 出生（spawnTimer>0，朝下），
 * 中路环墙顶已破、基地两列（12/13）全程无钢；玩家在东侧 (18,15) 且带护盾。
 * 旧行为：目标层已标 DEFEND/HUNT，但站位层因护盾跳过 DEFEND 守位，通用 pickStance
 * 把玩家拉去 (12,5) 北侧对枪，基地随后被中路纵向炮弹击毁。
 */
import { describe, expect, it } from 'bun:test'
import { BASE_POS, CELL, GRID } from '../../src/constants'
import type { StageData, Tank } from '../../src/types'
import type { World } from '../../src/game/World'
import { Simulation } from '../../src/game/Simulation'
import { clearArena, placeEnemy, positionPlayer, seedWorld } from '../helpers'
import { GoalController, GOAL_HUNT } from '../../src/ai/rule'
import { cellCanHit } from '../../src/ai/rule/core/goal-geom'
import { tankCell } from '../../src/ai/rule/core/grid'
import { matchKeyOf } from '../../src/ai/rule/goal-set'
import {
  midLaneDirectThreat,
  midLaneGuardCell,
  midLaneNoSteel,
} from '../../src/ai/rule/goals/mid-lane'

function arena(): StageData {
  const tiles: string[] = []
  for (let r = 0; r < GRID; r++) tiles.push('.'.repeat(GRID))
  return { id: 9914, name: 'g14 fixes arena', tiles, enemies: ['basic'] }
}

function makeWorld(): World {
  const world = seedWorld(14)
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
  world.baseHp = 34
  const p = world.player!
  p.spawnTimer = 0
  p.shieldTimer = 0
  p.lastFire = -9999
  p.nextFireInterval = 826
  p.speed = 1.0918926368300648
  p.bulletSpeed = 4.333333333333333
  p.damage = 105
  return world
}

function huntToken(enemy: Tank, defend = true) {
  const c = tankCell(enemy)
  const center = { col: Math.min(24, c.col + 1), row: Math.min(24, c.row + 1) }
  return {
    type: GOAL_HUNT,
    targetKind: 2,
    slot: 1,
    cell: Math.min(24, center.col) + 25 * Math.min(24, center.row),
    matchKey: matchKeyOf(enemy.aiState?.level, false, center.col, center.row),
    trackId: enemy.id,
    ...(defend ? { defend: true } : {}),
  }
}

describe('g14 中路无钢关卡：中路纵向直击基地 ⇒ 驻扎中路对枪/挡枪', () => {
  it('中路（基地两列 12/13）无钢 ⇒ midLaneNoSteel=true；任一列出现钢 ⇒ false', () => {
    const w = makeWorld()
    expect(midLaneNoSteel(w)).toBe(true)
    w.tileMap.grid[10]![12] = 'steel'
    expect(midLaneNoSteel(w)).toBe(false)
    w.tileMap.grid[10]![12] = 'empty'
    w.tileMap.grid[8]![13] = 'steel'
    expect(midLaneNoSteel(w)).toBe(false)
  })

  it('中路砖墙已击穿 + 敌车 col12 row0 朝下（含出生闪烁期）⇒ 识别为中路纵向威胁', () => {
    const w = makeWorld()
    const e = placeEnemy(w, 12, 0, 'armor', 'down')
    e.spawnTimer = 817
    expect(midLaneDirectThreat(w)).toBe(e)
  })

  it('中路砖墙未击穿（环墙顶 row23 col12/13 仍有砖）⇒ 不触发本规则', () => {
    const w = makeWorld()
    const e = placeEnemy(w, 12, 0, 'armor', 'down')
    e.spawnTimer = 817
    w.tileMap.grid[23]![12] = 'brick'
    w.tileMap.grid[23]![13] = 'brick'
    expect(midLaneDirectThreat(w)).toBeNull()
  })

  it('守位格：中路 col12、位于敌车与基地之间、可向上对枪命中', () => {
    const w = makeWorld()
    positionPlayer(w, 18, 15, 'right')
    const p = w.player!
    const e = placeEnemy(w, 12, 0, 'armor', 'down')
    e.spawnTimer = 817
    const cell = midLaneGuardCell(w, p, e)
    expect(cell).not.toBeNull()
    expect(cell!.col).toBe(BASE_POS.col)
    expect(cell!.row).toBeGreaterThan(tankCell(e).row + 1)
    expect(cell!.row).toBeLessThanOrEqual(BASE_POS.row - 2)
    expect(cellCanHit(w, p, cell!.col, cell!.row, e)).toBe(true)
  })

  it('护盾期也必须驻扎中路：不再被通用 pickStance 拉去北侧 (12,5)', () => {
    const w = makeWorld()
    positionPlayer(w, 18, 15, 'right')
    const p = w.player!
    p.shieldTimer = 12000
    const e = placeEnemy(w, 12, 0, 'armor', 'down')
    e.spawnTimer = 817
    const ctl = new GoalController(w)
    ctl.setGoals([huntToken(e)])
    const sim = new Simulation(w, ctl)
    let dir: string | null = null
    for (let i = 0; i < 12; i++) {
      sim.tick()
      ctl.endFrame()
      dir = ctl.getMoveDirection()
    }
    expect(ctl.stanceSelector.state.lastStrategy).toBe('mid-lane-guard')
    const st = ctl.stanceCell
    expect(st).not.toBeNull()
    expect(st!.col).toBe(BASE_POS.col)
    // 朝中路走（西移/下行），不是北上 (12,5)。
    expect(dir === 'left' || dir === 'down').toBe(true)
    expect(p.x).toBeLessThan(18 * CELL)
  })

  it('中路有钢关卡不触发：不改变钢墙关卡的既有站位', () => {
    const w = makeWorld()
    w.tileMap.grid[10]![12] = 'steel'
    w.tileMap.rebuildBaseCache()
    positionPlayer(w, 18, 15, 'right')
    const e = placeEnemy(w, 12, 0, 'armor', 'down')
    e.spawnTimer = 817
    expect(midLaneDirectThreat(w)).toBeNull()
    const ctl = new GoalController(w)
    ctl.setGoals([huntToken(e)])
    const sim = new Simulation(w, ctl)
    for (let i = 0; i < 6; i++) {
      sim.tick()
      ctl.endFrame()
      ctl.getMoveDirection()
    }
    expect(ctl.stanceSelector.state.lastStrategy).not.toBe('mid-lane-guard')
  })
})
