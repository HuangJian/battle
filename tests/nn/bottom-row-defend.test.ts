/**
 * bottom-row-defend.test.ts — 底行「无钢 + 炮口朝东/西」就算基地威胁（用户口径 2026-12-14）。
 *
 * 背景（x202 g154）：底行的 468 沿最底行向基地走，环墙还在时它不算 DEFEND 威胁 —— 主目标是北面
 * 的另一辆（`act=HUNT:611`）；等它把环墙打穿、进了判据，已经贴到基地。用户口径：只要底行、炮口
 * 朝东/西、与基地/环墙之间**没有钢**（砖能打掉，不算隔离），就直接进 DEFEND + HUNT。
 */
import { describe, expect, it } from 'bun:test'
import { GRID } from '../../src/constants'
import { World } from '../../src/game/World'
import { clearArena, placeEnemy, positionPlayer, seedWorld } from '../helpers'
import type { StageData } from '../../src/types'
import { RING_CELLS } from '../../src/utils/base-ring'
import { bottomRowLaneThreat, defendThreats } from '../../src/ai/rule/defend-threat'
import { GOAL_DEFEND, GOAL_HUNT } from '../../src/ai/rule'
import { inferGoals } from '../../src/ai/rule/auto-goal'

function arena(): StageData {
  const tiles: string[] = []
  for (let r = 0; r < GRID; r++) tiles.push('.'.repeat(GRID))
  return { id: 9904, name: 'bottom-row arena', tiles, enemies: ['basic'] }
}

function makeWorld(): World {
  const world = seedWorld(13)
  world.state = 'playing'
  world.loadStageData(arena(), 0)
  clearArena(world)
  for (const c of RING_CELLS) world.tileMap.grid[c.row]![c.col] = 'brick'
  world.tileMap.rebuildBaseCache()
  world.spawnQueue = []
  world.tanks = []
  world.enemiesSpawned = 0
  world.enemiesTotal = 1
  world.enemiesRemaining = 1
  const p = world.player!
  p.spawnTimer = 0
  p.shieldTimer = 0
  return world
}

describe('c5：底行无钢射界 = 基地威胁', () => {
  it('底行、炮口朝西、到环墙全空 ⇒ 威胁', () => {
    const w = makeWorld()
    const e = placeEnemy(w, 20, 24, 'basic', 'left')
    expect(bottomRowLaneThreat(w.tileMap, e)).toBe(true)
  })

  it('中间有砖 ⇒ 仍算（砖能打掉）；有钢 ⇒ 不算（永远打不通）', () => {
    const w = makeWorld()
    const e = placeEnemy(w, 20, 24, 'basic', 'left')
    w.tileMap.grid[24]![16] = 'brick'
    w.tileMap.rebuildBaseCache()
    expect(bottomRowLaneThreat(w.tileMap, e)).toBe(true)
    w.tileMap.grid[24]![16] = 'steel'
    w.tileMap.rebuildBaseCache()
    expect(bottomRowLaneThreat(w.tileMap, e)).toBe(false)
  })

  it('炮口朝北/朝南 ⇒ 不算；不在最底两行 ⇒ 不算', () => {
    const w = makeWorld()
    const up = placeEnemy(w, 20, 24, 'basic', 'up')
    expect(bottomRowLaneThreat(w.tileMap, up)).toBe(false)
    up.dir = 'down'
    expect(bottomRowLaneThreat(w.tileMap, up)).toBe(false)
    const higher = placeEnemy(w, 20, 20, 'basic', 'left')
    expect(bottomRowLaneThreat(w.tileMap, higher)).toBe(false)
  })

  it('炮口现在转开了，但 100 拍内有过东/西 ⇒ 仍算；超过窗口 ⇒ 不算', () => {
    const w = makeWorld()
    const e = placeEnemy(w, 20, 24, 'basic', 'up')
    w.frame = 500
    e.lastHorizFrame = 450 // 50 拍前还沿底行打
    expect(bottomRowLaneThreat(w.tileMap, e, w.frame)).toBe(true)
    e.lastHorizFrame = 300 // 200 拍前：过了窗口
    expect(bottomRowLaneThreat(w.tileMap, e, w.frame)).toBe(false)
  })

  it('历史窗口也要看钢：中间有钢 ⇒ 不算', () => {
    const w = makeWorld()
    const e = placeEnemy(w, 20, 24, 'basic', 'up')
    w.frame = 500
    e.lastHorizFrame = 490
    w.tileMap.grid[24]![16] = 'steel'
    w.tileMap.rebuildBaseCache()
    expect(bottomRowLaneThreat(w.tileMap, e, w.frame)).toBe(false)
  })

  it('目标层：底行威胁进 DEFEND，主 HUNT 指向它', () => {
    const w = makeWorld()
    positionPlayer(w, 20, 12, 'up') // 玩家在北边，离基地远
    const e = placeEnemy(w, 20, 24, 'basic', 'left')
    const threats = defendThreats(w)
    expect(threats.some((t) => t.id === e.id)).toBe(true)
    const goals = inferGoals(w, { defendDist: 8, ringDanger: 2, pickupRadius: 0, shoot: false })
    expect(goals.map((g) => g.type)).toContain(GOAL_DEFEND)
    const hunt = goals.find((g) => g.type === GOAL_HUNT)
    expect(hunt?.trackId).toBe(e.id)
  })
})
