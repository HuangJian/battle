/**
 * g165-t2500-rule-takeoff 0:36 确定性回归（2026-12-22 用户口径）：
 *   地图上同时有多辆「南下转直击」敌车时，优先处理最南端的一辆；
 *   单辆时不改变既有 tier 总排序（defend/base_now 优先级保持）。
 */
import { describe, expect, it } from 'bun:test'
import { BASE_POS, GRID } from '../../src/constants'
import type { StageData } from '../../src/types'
import { clearArena, placeEnemy, positionPlayer, seedWorld } from '../helpers'
import { rankTargets, type TargetCandidate } from '../../src/ai/rule/goals/target-priority'
import { GoalController, GOAL_HUNT } from '../../src/ai/rule'
import { tryDirectFire } from '../../src/ai/rule/exec/fire-control'
import { matchKeyOf } from '../../src/ai/rule/goal-set'
import {
  southMultiStrikeSouthmost,
  southRowsToBottom,
  southStrikeThreat,
} from '../../src/ai/rule/goals/south-lane'

function arena(): StageData {
  const tiles: string[] = []
  for (let r = 0; r < GRID; r++) tiles.push('.'.repeat(GRID))
  return { id: 91650, name: 'g165 southmost arena', tiles, enemies: ['basic'] }
}

function makeWorld(): ReturnType<typeof seedWorld> {
  const world = seedWorld(16500)
  world.state = 'playing'
  world.loadStageData(arena(), 0)
  clearArena(world)
  world.spawnQueue = []
  world.tanks = []
  world.enemiesSpawned = 2
  world.enemiesTotal = 99
  world.enemiesRemaining = 99
  world.baseMaxHp = 120
  world.baseHp = 120
  const p = world.player!
  p.spawnTimer = 0
  p.shieldTimer = 0
  p.lastFire = -9999
  positionPlayer(world, 8, 13, 'down')
  return world
}

describe('g165 0:36：多辆南下转直击 → 最南端优先', () => {
  it('两辆南下转直击时选最南端，即使北车靠玩家更近且残血（closeBonus + hp 折扣）', () => {
    const w = makeWorld()
    const p = w.player!
    const north = placeEnemy(w, 6, 12, 'basic', 'down')
    north.hp = 145 // 旧 threatScore 再 −2
    const south = placeEnemy(w, 7, 22, 'basic', 'down')
    const passer = placeEnemy(w, 18, 21, 'basic', 'left') // 近基地的 DEFEND 车
    expect(southStrikeThreat(w, north)).toBe(true)
    expect(southStrikeThreat(w, south)).toBe(true)
    expect(southRowsToBottom(north)).toBeGreaterThan(southRowsToBottom(south))
    expect(southMultiStrikeSouthmost(w, p)?.id).toBe(south.id)

    const out: TargetCandidate[] = []
    rankTargets(w, p, { defendIds: new Set([passer.id]), defending: true }, out)
    expect(out.find((c) => c.tank.id === north.id)?.tier).toBe('south_lane')
    expect(out[0]!.tank.id).toBe(south.id)
  })

  it('两车只差 1 行时不触发（g217 北侧车可直射环墙）：保持旧威胁分排序', () => {
    const w = makeWorld()
    const p = w.player!
    const north = placeEnemy(w, 13, 3, 'basic', 'down')
    const south = placeEnemy(w, 9, 4, 'power', 'down')
    expect(southRowsToBottom(north) - southRowsToBottom(south)).toBe(1)
    expect(southMultiStrikeSouthmost(w, p)?.id).toBe(south.id)
    const out: TargetCandidate[] = []
    rankTargets(w, p, { defendIds: new Set(), nearBase: false }, out)
    expect(out[0]!.tank.id).toBe(north.id)
  })

  it('当前第一弹道被普通墙挡住（lane=wall）时不接管，保留其主目标', () => {
    const w = makeWorld()
    const p = w.player!
    const north = placeEnemy(w, 13, 3, 'basic', 'down')
    w.tileMap.grid[10]![13] = 'brick'
    w.tileMap.rebuildBaseCache()
    const south = placeEnemy(w, 1, 11, 'basic', 'down')
    expect(southStrikeThreat(w, north)).toBe(true)
    expect(southStrikeThreat(w, south)).toBe(true)
    expect(southMultiStrikeSouthmost(w, p)?.id).toBe(south.id)
    const out: TargetCandidate[] = []
    rankTargets(w, p, { defendIds: new Set(), nearBase: false }, out)
    expect(out[0]!.tank.id).toBe(north.id)
  })

  it('两车都已在 DEFEND 队列时保留旧威胁分排序（g1898 两辆环墙直击车）', () => {
    const w = makeWorld()
    const p = w.player!
    const north = placeEnemy(w, 12, 10, 'basic', 'down')
    const south = placeEnemy(w, 1, 15, 'basic', 'down')
    expect(southStrikeThreat(w, north)).toBe(true)
    expect(southStrikeThreat(w, south)).toBe(true)
    expect(southMultiStrikeSouthmost(w, p)?.id).toBe(south.id)
    const out: TargetCandidate[] = []
    rankTargets(w, p, { defendIds: new Set([north.id, south.id]), defending: true }, out)
    expect(out[0]!.defend).toBe(true)
    expect(out[0]!.tank.id).toBe(north.id)
  })

  it('只有一辆南下转直击时不触发：仍按 defend 层高于 south_lane', () => {
    const w = makeWorld()
    const p = w.player!
    const lone = placeEnemy(w, 7, 22, 'basic', 'down')
    const def = placeEnemy(w, 18, 21, 'basic', 'left')
    expect(southMultiStrikeSouthmost(w, p)).toBe(null)
    const out: TargetCandidate[] = []
    rankTargets(w, p, { defendIds: new Set([def.id]), defending: true }, out)
    expect(out[0]!.tank.id).toBe(def.id)
    expect(out.find((c) => c.tank.id === lone.id)?.tier).toBe('south_lane')
  })

  it('已在底行的直击位车算最南端（rowsToBottom=0）且出生闪烁期不抢主目标', () => {
    const w = makeWorld()
    const p = w.player!
    const bottom = placeEnemy(w, 7, 24, 'basic', 'right')
    const upper = placeEnemy(w, 7, 18, 'basic', 'down')
    const spawning = placeEnemy(w, 8, 25, 'basic', 'down')
    spawning.spawnTimer = 100
    expect(southMultiStrikeSouthmost(w, p)?.id).toBe(bottom.id)
    const out: TargetCandidate[] = []
    rankTargets(w, p, { defendIds: new Set(), nearBase: false }, out)
    expect(out[0]!.tank.id).toBe(bottom.id)
    expect(out.find((c) => c.tank.id === upper.id)?.tier).toBe('south_lane')
    expect(BASE_POS.col).toBe(12)
  })
})

describe('g165 0:36：赶路途中顺手开火', () => {
  it('当前朝向前方任何敌车都可顺手前向枪（不限南下转直击）', () => {
    const w = makeWorld()
    const p = w.player!
    p.x = 7 * 16 + 16
    p.y = 15 * 16
    p.dir = 'down'
    const tracked = placeEnemy(w, 20, 22, 'basic', 'down')
    const ordinary = placeEnemy(w, 7, 18, 'basic', 'up') // 非南下转直击
    expect(southStrikeThreat(w, ordinary)).toBe(false)
    const ctl = new GoalController(w)
    ctl.setGoals([
      {
        type: GOAL_HUNT,
        targetKind: 2,
        slot: 1,
        cell: 13 * 25 + 23,
        trackId: tracked.id,
        matchKey: matchKeyOf(tracked.aiState?.level, false, 20, 22),
      },
    ])
    expect(ctl.committedShotCanHit(p, 'down')).toBe(true)
  })

  it('其它南下转直击敌车有转头命中解时转头打一枪，随后继续赶路', () => {
    const w = makeWorld()
    const p = w.player!
    p.x = 7 * 16 + 16
    p.y = 15 * 16
    p.dir = 'up' // 背对北上，目标在下方
    const tracked = placeEnemy(w, 20, 22, 'basic', 'down')
    const peer = placeEnemy(w, 7, 18, 'basic', 'down')
    expect(southStrikeThreat(w, peer)).toBe(true)
    const ctl = new GoalController(w)
    ctl.setGoals([
      {
        type: GOAL_HUNT,
        targetKind: 2,
        slot: 1,
        cell: 13 * 25 + 23,
        trackId: tracked.id,
        matchKey: matchKeyOf(tracked.aiState?.level, false, 20, 22),
      },
    ])
    ctl.stanceSelector.state.lastStrategy = 'sticky'
    expect(tryDirectFire(ctl, p, GOAL_HUNT)).toBe(true)
    expect(ctl.fireAimDir).toBe('down')
    expect(ctl.moveDir).toBe('down')
  })
})
