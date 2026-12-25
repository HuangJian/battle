/**
 * g11-t2000-rule-takeoff 0:26 问题回归（2026-12-19）：
 * 两辆「南下转直击」敌车从西侧南下、玩家在其侧后方时：
 *   ① 立即回防（HUNT 指向南下威胁、不朝其它无威胁敌车开火/不进 SHOOT/不绕路拾取）；
 *   ② 寻路/封路位优先靠近基地（当前目标自身无夹缝格时，扫同场其它南下威胁取基地侧封路格）；
 *   ③ 能迅速进入敌车所在列开火 ⇒ 主动进入该列，一边赶路（向下）一边向该敌车开火。
 */
import { describe, expect, it } from 'bun:test'
import { BASE_POS, GRID } from '../../src/constants'
import type { StageData } from '../../src/types'
import { World } from '../../src/game/World'
import { clearArena, makePowerUp, placeEnemy, positionPlayer, seedWorld } from '../helpers'
import { GoalController } from '../../src/ai/rule'
import { inferGoals } from '../../src/ai/rule/auto-goal'
import { GOAL_HUNT, GOAL_PICKUP, GOAL_SHOOT } from '../../src/ai/rule/types'
import {
  southCanChaseColumn,
  southColumnChaseCell,
  southQuickColumnEnemy,
  southReturnBlockCell,
  southReturnTarget,
  southReturnWorthy,
} from '../../src/ai/rule/goals/south-lane'

function arena(): StageData {
  const tiles: string[] = []
  for (let r = 0; r < GRID; r++) tiles.push('.'.repeat(GRID))
  return { id: 9966, name: 'g11 fixes arena', tiles, enemies: ['basic'] }
}

function makeWorld(baseHp = 77): World {
  const world = seedWorld(11)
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
  p.lastFire = -1_000_000
  p.lastTurnMs = -1_000_000
  return world
}

describe('g11 replay fixes', () => {
  it('0:26 识别可快速入列开火的南下威胁（同列优先，其次横向 ≤2 格）', () => {
    const w = makeWorld()
    const p = w.player!
    positionPlayer(w, 10, 10, 'left')
    const armor = placeEnemy(w, 8, 15, 'armor', 'down')
    const basic = placeEnemy(w, 10, 16, 'basic', 'down')
    const fast = placeEnemy(w, 1, 10, 'fast', 'left')
    expect(southCanChaseColumn(w, p, armor)).toBe(true)
    expect(southCanChaseColumn(w, p, basic)).toBe(true)
    expect(southCanChaseColumn(w, p, fast)).toBe(false)
    expect(southReturnWorthy(w, p, armor)).toBe(true)
    expect(southReturnWorthy(w, p, basic)).toBe(true)
    expect(southQuickColumnEnemy(w, p, null)?.id).toBe(basic.id)
    expect(southColumnChaseCell(w, p, basic)).toEqual({ col: 10, row: 14 })
    expect(southColumnChaseCell(w, p, armor)).toEqual({ col: 8, row: 13 })
    expect(southReturnTarget(w, p, null)?.id).toBe(basic.id)
    basic.alive = false
    expect(southQuickColumnEnemy(w, p, null)?.id).toBe(armor.id)
  })

  it('0:26 立即回防：HUNT 指向南下威胁，不 SHOOT、不捡道具', () => {
    const w = makeWorld(77)
    positionPlayer(w, 10, 10, 'left')
    const armor = placeEnemy(w, 8, 15, 'armor', 'down')
    const basic = placeEnemy(w, 10, 16, 'basic', 'down')
    placeEnemy(w, 1, 10, 'fast', 'left')
    w.powerUps.push(makePowerUp(8, 11, 'shield'))
    const goals = inferGoals(w, {
      pickupRadius: 8,
      pickupWide: 16,
      pickupDetour: 6,
      pickupValueBonus: 4,
      ringDanger: -1,
      shoot: true,
      shootStand: true,
      shootDuel: true,
    })
    expect(goals.some((g) => g.type === GOAL_PICKUP)).toBe(false)
    expect(goals.some((g) => g.type === GOAL_SHOOT)).toBe(false)
    const hunt = goals.find((g) => g.type === GOAL_HUNT)
    expect([armor.id, basic.id]).toContain(hunt?.trackId ?? -1)
  })

  it('0:26 同列走基地侧封路格（一路向下边打），跨列走敌车列追击格，并扫同场威胁取封路格', () => {
    const w = makeWorld(77)
    const p = w.player!
    positionPlayer(w, 10, 10, 'left')
    const armor = placeEnemy(w, 8, 15, 'armor', 'down')
    const basic = placeEnemy(w, 10, 16, 'basic', 'down')
    const goals = inferGoals(w, { pickupRadius: 0, ringDanger: -1, shoot: false })
    // 当前目标 basic 与基地侧封路位同列 (col10,row24) ⇒ 直接走封路位，不另起追击格。
    const ctl1 = new GoalController(w, { replanEvery: 30 })
    ctl1.setGoals(goals)
    expect(ctl1.chooseStance(p, basic)).toEqual({ col: 10, row: GRID - 2 })
    // 当前目标 armor(col8) 与封路位(col10) 不同列 ⇒ 进入敌车所在列、其上方 2 行边赶路边打。
    const ctl2 = new GoalController(w, { replanEvery: 30 })
    ctl2.setGoals(goals)
    expect(ctl2.chooseStance(p, armor)).toEqual({ col: 8, row: 13 })
    // 当前目标 basic(col10) 自身无夹缝封路格，但同场 armor(col8) 给出靠基地一侧 (col10,row24)。
    expect(southReturnBlockCell(w, p, basic)).toEqual({ col: BASE_POS.col - 2, row: GRID - 2 })
  })

  it('0:26 不向其它无威胁敌车（同排左侧 fast）转头开火；进入列后边走边向下打', () => {
    const w = makeWorld(77)
    const p = w.player!
    positionPlayer(w, 10, 10, 'left')
    placeEnemy(w, 8, 15, 'armor', 'down')
    const basic = placeEnemy(w, 10, 16, 'basic', 'down')
    placeEnemy(w, 1, 10, 'fast', 'left')
    const goals = inferGoals(w, { pickupRadius: 0, ringDanger: -1, shoot: false })
    const ctl = new GoalController(w, { replanEvery: 30 })
    ctl.setGoals(goals)
    // 首拍：目标在正下方同列；不向左转头打 fast。
    expect(ctl.isFiring()).toBe(false)
    expect(ctl.getMoveDirection()).not.toBeNull()
    // 已在敌车所在列且朝下：一边向下赶路一边向 basic 开火（moveDir 保持 down）。
    positionPlayer(w, 10, 10, 'down')
    p.x = 160
    p.y = 160
    const ctl2 = new GoalController(w, { replanEvery: 30 })
    ctl2.setGoals(inferGoals(w, { pickupRadius: 0, ringDanger: -1, shoot: false }))
    expect(ctl2.getMoveDirection()).toBe('down')
    expect(ctl2.isFiring()).toBe(true)
    Boolean(basic)
  })
})
