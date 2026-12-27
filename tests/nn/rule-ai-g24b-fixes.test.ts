/**
 * g24-t2000-rule-takeoff.replay 0:34「先南再北再南摇摆」两个机制根源的确定性回归：
 *   ① 目标层：远北 DEFEND 目标的 dBase 跨过 nearLead 硬阈值（18）回落时，主目标不得翻转；
 *      上一拍被 nearLead 夺回主目标的南下威胁应保持滞回（`nearLeadStickyId`）。
 *   ② 执行层：追踪正在逼近底行的南下转直击威胁、基地残血且玩家尚未到底行时，
 *      `defend-hold` 不得原地守位（会把南下车放到底行弹道），应交回底行封路逻辑。
 */
import { describe, expect, it } from 'bun:test'
import { CELL, GRID } from '../../src/constants'
import type { StageData } from '../../src/types'
import { clearArena, placeEnemy, positionPlayer, seedWorld } from '../helpers'
import { rankTargets, type TargetCandidate } from '../../src/ai/rule/goals/target-priority'
import { GOAL_HUNT, GoalController } from '../../src/ai/rule'

function arena(): StageData {
  const tiles: string[] = []
  for (let r = 0; r < GRID; r++) tiles.push('.'.repeat(GRID))
  return { id: 9943, name: 'g24b fixes arena', tiles, enemies: ['basic'] }
}

function makeWorld(): World {
  const world = seedWorld(24)
  world.state = 'playing'
  world.loadStageData(arena(), 0)
  clearArena(world)
  world.spawnQueue = []
  world.tanks = []
  world.enemiesSpawned = 0
  world.enemiesTotal = 99
  world.enemiesRemaining = 99
  world.baseMaxHp = 120
  world.baseHp = 70
  const p = world.player!
  p.spawnTimer = 0
  p.shieldTimer = 0
  return world
}

type World = import('../../src/game/World').World

describe('g24 0:34 目标层：nearLead 跨阈值滞回', () => {
  it('远目标 dBase 从 18 以上回落到 17 时，上一拍的南下主目标保持第一（不翻转）', () => {
    const w = makeWorld()
    // 远北 DEFEND 威胁：c2 经邻格 (13,9) 的基地列射击位成立；本列被钢切断 ⇒ 不威胁基地。
    // 中心 (15,10)，dBase 17。
    const far = placeEnemy(w, 14, 9, 'basic', 'down')
    w.tileMap.grid[10]![14] = 'brick'
    w.tileMap.grid[11]![14] = 'steel'
    // 南下转直射威胁：中心 (16,21)，dBase 7，southLanePriorityThreat。
    const south = placeEnemy(w, 15, 20, 'basic', 'down')

    // 2026-12-27 hard-s20 t2249 上半区 ST 中断规则在 baseNow 默认开启时会先于 nearLead 把
    // south 提到第一；本用例隔离 nearLead 层，固定 baseNow:false 保持既有分层对照。
    const ctx = { defendIds: new Set([far.id]), defending: true, baseNow: false }
    // 对照：不带滞回时 dBase(best)=17 < 18 ⇒ nearLead 不触发，defend 排第一（即摇摆的来源）。
    const plain: TargetCandidate[] = []
    rankTargets(w, w.player, ctx, plain)
    expect(plain[0]!.tank.id).toBe(far.id)

    // 带滞回：上一拍主目标是 south ⇒ 即使远目标 dBase 跌到 17 也保持 south 第一。
    const sticky: TargetCandidate[] = []
    rankTargets(w, w.player, { ...ctx, nearLeadStickyId: south.id }, sticky)
    expect(sticky[0]!.tank.id).toBe(south.id)
  })

  it('远目标 dBase 仍 >=18 时，nearLead 原有行为不受影响', () => {
    const w = makeWorld()
    // 把远目标放更远：中心 (15,6) ⇒ dBase 3+18=21（仍不威胁基地）。
    const far = placeEnemy(w, 14, 5, 'basic', 'down')
    w.tileMap.grid[6]![14] = 'brick'
    w.tileMap.grid[7]![14] = 'steel'
    const south = placeEnemy(w, 15, 20, 'basic', 'down')
    const out: TargetCandidate[] = []
    rankTargets(w, w.player, { defendIds: new Set([far.id]), defending: true }, out)
    expect(out[0]!.tank.id).toBe(south.id)
  })
})

describe('g24 0:34 执行层：南下车逼近底行时不得 defend-hold 冻结', () => {
  it('基地残血 + 追踪南下转直击车 + 玩家未到底行 ⇒ 不原地守位，交回底行封路', () => {
    const w = makeWorld()
    // 复现 0:34 几何：玩家 (6,19) 朝上，敌车 (4,18) 朝下载入基地列走廊。
    positionPlayer(w, 6, 19, 'up')
    const p = w.player!
    p.hp = 15
    const e = placeEnemy(w, 4, 18, 'basic', 'down')
    e.hp = 95
    const ctl = new GoalController(w, { threatStep: false, safeEntry: false, dodge: false })
    ctl.setGoals([
      { type: GOAL_HUNT, targetKind: 2, slot: 0, cell: 4 + 25 * 18, trackId: e.id, defend: true },
    ])
    const cell = ctl.chooseStance(p, e)
    // 修复前：lastStrategy === 'defend-hold'，cell = tankCell(player)（23 拍不动）。
    expect(ctl.stanceSelector.state.lastStrategy).not.toBe('defend-hold')
    expect(cell).not.toBeNull()
    expect(cell!.row).toBeGreaterThanOrEqual(GRID - 2)
    expect(cell!.row).toBeGreaterThan(tankCellOf(p).row)
  })

  it('基地满血时不接管（hold 行为保持）', () => {
    const w = makeWorld()
    w.baseHp = 120
    positionPlayer(w, 6, 19, 'up')
    const p = w.player!
    const e = placeEnemy(w, 4, 18, 'basic', 'down')
    const ctl = new GoalController(w, { threatStep: false, safeEntry: false, dodge: false })
    ctl.setGoals([
      { type: GOAL_HUNT, targetKind: 2, slot: 0, cell: 4 + 25 * 18, trackId: e.id, defend: true },
    ])
    ctl.chooseStance(p, e)
    expect(ctl.stanceSelector.state.lastStrategy).toBe('defend-hold')
  })
})

function tankCellOf(p: { x: number; y: number }): { col: number; row: number } {
  return { col: Math.floor(p.x / CELL), row: Math.floor(p.y / CELL) }
}
