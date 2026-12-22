/**
 * g13 回放追击契约（2026-12-17 二次回放）：基地残血时「南下转直击」敌车从中部南下，
 * player 必须立即追击并在其抵近底行前击杀（不能停在远程向北打别的车/被钢墙挡死的格）。
 */
import { describe, expect, it } from 'bun:test'
import { GRID } from '../../src/constants'
import type { World } from '../../src/game/World'
import type { StageData } from '../../src/types'
import { GoalController, GOAL_HUNT } from '../../src/ai/rule'
import { inferGoals } from '../../src/ai/rule/auto-goal'
import { southLaneInterceptCell } from '../../src/ai/rule/predict'
import { southLanePriorityThreat } from '../../src/ai/rule/defend-threat'
import { clearArena, placeEnemy, seedWorld } from '../helpers'

function arenaWorld(baseHp = 34): World {
  const tiles: string[] = []
  for (let r = 0; r < GRID; r++) tiles.push('.'.repeat(GRID))
  const stage: StageData = { id: 9937, name: 'g13-chase arena', tiles, enemies: ['basic'] }
  const w = seedWorld(29)
  w.state = 'playing'
  w.loadStageData(stage, 0)
  clearArena(w)
  w.spawnQueue = []
  w.tanks = []
  w.enemiesSpawned = 4
  w.enemiesTotal = 20
  w.enemiesRemaining = 4
  const p = w.player!
  p.spawnTimer = 0
  p.shieldTimer = 0
  w.baseMaxHp = 120
  w.baseHp = baseHp
  return w
}

describe('Rule AI g13 回放追击修复', () => {
  it('南下拦截格按真实弹带中心选点：不选被 col12 钢墙挡死的 (11,10)', () => {
    const w = arenaWorld()
    const p = w.player!
    p.x = 208
    p.y = 160
    p.dir = 'left'
    // g13 中部结构：col12/13 的 row12/13 是钢，站 col11 向下弹带会压到 col12 钢墙。
    for (const r of [12, 13]) {
      w.tileMap.grid[r]![12] = 'steel'
      w.tileMap.grid[r]![13] = 'steel'
    }
    const enemy = placeEnemy(w, 10, 12, 'armor', 'down')
    expect(southLanePriorityThreat(w, enemy)).toBe(true)
    const cell = southLaneInterceptCell(w, p, enemy)
    expect(cell).not.toBeNull()
    expect(cell).not.toEqual({ col: 11, row: 10 })
  })

  it('基地残血 + 玩家在上方：对南下转直击车立即南下追击（站位落点低于敌车）', () => {
    const w = arenaWorld()
    const p = w.player!
    p.x = 208
    p.y = 160
    p.dir = 'left'
    p.shieldTimer = 10000 // g13 玩家带盾（hp=5）
    for (const r of [12, 13]) {
      w.tileMap.grid[r]![12] = 'steel'
      w.tileMap.grid[r]![13] = 'steel'
    }
    for (let c = 11; c <= 14; c++) w.tileMap.grid[23]![c] = 'brick'
    w.tileMap.grid[24]![11] = 'brick'
    w.tileMap.grid[24]![12] = 'base'
    w.tileMap.grid[24]![13] = 'base'
    w.tileMap.grid[25]![12] = 'base'
    w.tileMap.grid[25]![13] = 'base'
    const south = placeEnemy(w, 10, 12, 'armor', 'down')
    const far = placeEnemy(w, 13, 0, 'basic', 'right')
    const goals = inferGoals(w, { pickupRadius: 0, ringDanger: -1, shoot: false })
    const primary = goals.find((g) => g.type === GOAL_HUNT)
    expect(primary?.trackId).toBe(south.id)
    const ctl = new GoalController(w, { replanEvery: 30, huntAnyTarget: true })
    const stance = ctl.chooseStance(p, south)
    expect(stance).not.toBeNull()
    // 追击落点应在敌车当前行（12）之下，朝底行方向压过去，而不是停在更北的远程位。
    expect(stance!.row).toBeGreaterThan(12)
    Boolean(far)
  })
})
