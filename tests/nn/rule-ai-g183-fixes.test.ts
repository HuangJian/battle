/**
 * g183-t2500-rule-takeoff.replay 两个问题的确定性回归（2026-12-21 用户口径）：
 *   ① 0:36 玩家斜顶在敌车右上（子弹从敌车顶缘上方 0.1px 擦过）：挡路盲开火每冷却一发、
 *      整个冰冻期 13 发全空、原地卡 591 拍 —— 冰冻期/站定连续两发瞄敌未中 ⇒ 更改对齐站位；
 *      被敌车顶死且侧移不可用 ⇒ 朝反方向后撤脱困（必要时开墙）。
 *   ② 1:23 底行西侧两辆敌车处于直击位（DEFEND），玩家却北行去 8 格外的低价值 decoy：
 *      DEFEND 期低价值道具不得走通用近半径（defend target 优先级远高于低价值拾取）。
 */
import { describe, expect, it } from 'bun:test'
import { GRID } from '../../src/constants'
import type { StageData } from '../../src/types'
import { World } from '../../src/game/World'
import { Simulation } from '../../src/game/Simulation'
import { clearArena, makePowerUp, placeEnemy, positionPlayer, seedWorld } from '../helpers'
import { GoalController } from '../../src/ai/rule'
import { GOAL_DEFEND, GOAL_NAVIGATE, GOAL_PICKUP } from '../../src/ai/rule/types'
import { inferGoals } from '../../src/ai/rule/auto-goal'
import { trackAimMisses, type AimMissState } from '../../src/ai/rule/exec/tracking'
import {
  bestPickup,
  HIGH_VALUE_PICKUPS,
  LOW_VALUE_PICKUPS,
  NO_PICKUPS,
} from '../../src/ai/rule/goals/goal-pickup'

function arena(): StageData {
  const tiles: string[] = []
  for (let r = 0; r < GRID; r++) tiles.push('.'.repeat(GRID))
  return { id: 9983, name: 'g183 fixes arena', tiles, enemies: ['basic'] }
}

function makeWorld(): World {
  const world = seedWorld(183)
  world.state = 'playing'
  world.loadStageData(arena(), 0)
  clearArena(world)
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
  return world
}

/** 复刻 g183 k≈2185 的几何：玩家在 (9,10) 走廊，敌车斜顶在右下 (192,179.1)，上下是砖。 */
function pinWorld(): { w: World; ctl: GoalController } {
  const w = makeWorld()
  // 走廊上下封砖（与录像一致：row9 / row12 的 col9,10）。
  for (const r of [9, 12]) {
    w.tileMap.grid[r]![9] = 'brick'
    w.tileMap.grid[r]![10] = 'brick'
  }
  positionPlayer(w, 9, 10, 'right')
  const p = w.player!
  p.x = 159.4
  p.y = 160
  const e = placeEnemy(w, 12, 11, 'basic', 'down')
  e.x = 192
  e.y = 179.1
  // 冰冻期：敌车不动，复现「浪费 freeze」。
  w.freezeTimer = 60000
  const ctl = new GoalController(w, { replanEvery: 30 })
  ctl.setGoals([{ type: GOAL_NAVIGATE, targetKind: 1, slot: 0, cell: 14 + 25 * 10 }])
  return { w, ctl }
}

describe('g183 replay fixes', () => {
  it('问题1a：连续两发瞄敌未中 ⇒ 触发「更改对齐站位」信号（第三发不再原样放）', () => {
    const s: AimMissState = { aimMisses: 0, aimShotPending: false, aimShotSnapshot: 0 }
    // 账本在「下一发开火时」对账上一发：第 1 发记 pending；第 2 发未中 ⇒ misses=1；
    // 第 3 发再未中 ⇒ misses=2 触发（即打了两发空枪后、第三发前换站位）。
    expect(trackAimMisses(s, true, 0, false, 2)).toBe(false)
    expect(trackAimMisses(s, true, 0, false, 2)).toBe(false)
    expect(trackAimMisses(s, true, 0, false, 2)).toBe(true)
    // 命中即清零：不会再触发
    const s2: AimMissState = { aimMisses: 0, aimShotPending: false, aimShotSnapshot: 0 }
    expect(trackAimMisses(s2, true, 0, false, 2)).toBe(false)
    expect(trackAimMisses(s2, false, 1, false, 2)).toBe(false) // 在飞弹命中任何敌车
    expect(s2.aimMisses).toBe(0)
    expect(trackAimMisses(s2, true, 1, false, 2)).toBe(false)
    expect(trackAimMisses(s2, true, 1, false, 2)).toBe(false)
    expect(trackAimMisses(s2, true, 1, false, 2)).toBe(true)
    // 命中当前目标同样清零
    const s3: AimMissState = { aimMisses: 0, aimShotPending: false, aimShotSnapshot: 0 }
    trackAimMisses(s3, true, 5, false, 2)
    expect(trackAimMisses(s3, false, 5, true, 2)).toBe(false)
    expect(s3.aimShotPending).toBe(false)
  })

  it('问题1b：被敌车顶死且侧移不可用 ⇒ 周期性朝反方向后撤脱困（不再无限原地卡死）', () => {
    const { w, ctl } = pinWorld()
    let minX = Infinity
    const sim = new Simulation(w, ctl)
    for (let k = 0; k < 240 && w.state === 'playing'; k++) {
      sim.tick()
      ctl.endFrame()
      w.consumeEvents()
      minX = Math.min(minX, w.player!.x)
    }
    // 顶死会周期复发，但每次都能后撤脱离（minX 明显左移），而不是永远钉在原地。
    expect(minX).toBeLessThan(159.4 - 8)
    expect(ctl.tankPinDir).not.toBeNull()
  })

  it('问题2：DEFEND 期低价值道具不得走通用近半径（decoy@8 格不被捡）', () => {
    const w = makeWorld()
    const p = w.player!
    positionPlayer(w, 12, 20, 'up') // 中心 (13,21)
    // 底行车直视基地 ⇒ DEFEND。
    placeEnemy(w, 2, 24, 'fast', 'right')
    const decoy = makePowerUp(13, 13, 'decoy') // 中心 (13,13)，d=8
    w.powerUps.push(decoy)
    const opts = {
      near: 8,
      far: 16,
      dest: { col: 5, row: 25 },
      maxDetour: 6,
      valueBonus: 4,
      highRadius: 6,
      highTypes: HIGH_VALUE_PICKUPS,
      lowTypes: LOW_VALUE_PICKUPS,
      lowRadius: 4,
      lowNoDetour: false,
      mediumTypes: NO_PICKUPS,
      defending: true,
      tierGate: true,
    }
    expect(bestPickup(w, p, opts)).toBeNull()
    // 非 DEFEND 时低价值近邻仍按旧口径捡（保护 g24 口径）：d=4 的 decoy。
    const w2 = makeWorld()
    const p2 = w2.player!
    positionPlayer(w2, 12, 20, 'up')
    placeEnemy(w2, 2, 24, 'fast', 'right')
    w2.powerUps.push(makePowerUp(12, 16, 'decoy')) // 中心 (13,17)，d=4
    const free = { ...opts, defending: false, lowNoDetour: true, lowRadius: 5 }
    expect(bestPickup(w2, p2, free)?.type).toBe('decoy')
  })

  it('问题2b：inferGoals 在 DEFEND 期不因 8 格外 decoy 产生 PICKUP 目标', () => {
    const w = makeWorld()
    positionPlayer(w, 12, 20, 'up')
    placeEnemy(w, 2, 24, 'fast', 'right')
    w.powerUps.push(makePowerUp(13, 13, 'decoy'))
    const goals = inferGoals(w, {
      pickupRadius: 8,
      pickupWide: 16,
      pickupDetour: 6,
      pickupFirstRadius: 6,
      pickupValueBonus: 4,
    })
    expect(goals.some((g) => g.type === GOAL_DEFEND || g.defend === true)).toBe(true)
    const pk = goals.find((g) => g.type === GOAL_PICKUP)
    expect(pk).toBeUndefined()
  })
})
