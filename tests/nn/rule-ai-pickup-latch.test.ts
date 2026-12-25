/**
 * rule-ai-pickup-latch.test.ts — 拾取目标锁存（2026-12-24）。
 *
 * 人类标注 PICKUP 是「锁存目标直到拿到」：566 个被选道具 100% 拿到。
 * 规则旧口径每次 12 拍重规划都从零重算 bestPickup/safeValue，中价值道具
 * 会随 HUNT 目标移动在「顺路」与「不顺路」之间逐段出现/消失（x222 g94 在
 * shield 6 格处反复折返 483 拍直到过期）。新口径：上一目标集里有存活的
 * PICKUP token 时继续执行它（基础防守/临界门仍由外层分支接管）。
 */
import { describe, expect, it } from 'bun:test'
import { CELL, GRID } from '../../src/constants'
import type { StageData } from '../../src/types'
import type { World } from '../../src/game/World'
import { inferGoals } from '../../src/ai/rule/auto-goal'
import { GOAL_PICKUP } from '../../src/ai/rule/types'
import { PANEL_GOAL_OPTIONS } from '../../src/ai/rule/panel'
import { vertexForCell } from '../../src/ai/rule/goals/freeze-goals'
import { clearArena, makePowerUp, placeEnemy, positionPlayer, seedWorld } from '../helpers'

function arena(): StageData {
  const tiles: string[] = []
  for (let r = 0; r < GRID; r++) tiles.push('.'.repeat(GRID))
  return { id: 9966, name: 'pickup latch arena', tiles, enemies: ['basic'] }
}

function makeWorld(): World {
  const world = seedWorld(66)
  world.state = 'playing'
  world.loadStageData(arena(), 0)
  clearArena(world)
  world.spawnQueue = []
  world.tanks = []
  world.enemiesSpawned = 0
  world.enemiesTotal = 10
  world.enemiesRemaining = 10
  const p = world.player!
  p.spawnTimer = 0
  p.shieldTimer = 0
  return world
}

function panelOpts(prev?: ReturnType<typeof inferGoals>) {
  return {
    ...PANEL_GOAL_OPTIONS,
    pickupValueBonus: 4,
    pickupRadius: 8,
    pickupFirstRadius: 6,
    pickupWide: 16,
    pickupDetour: 6,
    takeover: true,
    prev,
  }
}

function hasPickup(goals: ReturnType<typeof inferGoals>, cell?: number): boolean {
  return goals.some((g) => g.type === GOAL_PICKUP && (cell === undefined || g.cell === cell))
}

describe('拾取目标锁存（人类 PICKUP latch 口径）', () => {
  it('上一拍选中的中价值道具（当前不顺路）仍保持在目标集中，不被重算丢掉', () => {
    const w = makeWorld()
    // 敌车在左上朝下：HUNT 目标在左上，道具在左下（绕路 >3 且路径在敌火线上）。
    placeEnemy(w, 2, 4, 'basic', 'down')
    positionPlayer(w, 5, 12, 'up')
    const pu = makePowerUp(2, 18, 'shield')
    w.powerUps.push(pu)
    const cell = vertexForCell(
      w,
      Math.floor((pu.x + pu.w / 2) / CELL),
      Math.floor((pu.y + pu.h / 2) / CELL),
    )
    expect(cell).toBeGreaterThanOrEqual(0)
    // 无 prev：重算路径不安全 + 绕路超限 ⇒ 不选。
    expect(hasPickup(inferGoals(w, panelOpts()))).toBe(false)
    // 有 prev：锁存同一道具。
    const latched = inferGoals(w, panelOpts([{ type: GOAL_PICKUP, targetKind: 1, slot: 0, cell }]))
    expect(hasPickup(latched, cell)).toBe(true)
  })

  it('终局期已锁存的道具不再被严格顺路门剥掉（g94 endgame 振荡）', () => {
    const w = makeWorld()
    w.enemiesRemaining = 2
    w.enemiesTotal = 2
    placeEnemy(w, 2, 4, 'basic', 'down')
    placeEnemy(w, 20, 4, 'basic', 'down')
    positionPlayer(w, 5, 12, 'up')
    const pu = makePowerUp(2, 18, 'shield')
    w.powerUps.push(pu)
    const cell = vertexForCell(
      w,
      Math.floor((pu.x + pu.w / 2) / CELL),
      Math.floor((pu.y + pu.h / 2) / CELL),
    )
    expect(hasPickup(inferGoals(w, panelOpts()))).toBe(false)
    const latched = inferGoals(w, panelOpts([{ type: GOAL_PICKUP, targetKind: 1, slot: 0, cell }]))
    expect(hasPickup(latched, cell)).toBe(true)
  })

  it('终局期 priority=1 的拾取不被严格顺路门剥掉（无需 prev 也能稳定）', () => {
    const w = makeWorld()
    w.enemiesRemaining = 2
    w.enemiesTotal = 2
    // 敌车朝上（火线朝北，南侧去道具的路安全）；全在北半区。
    placeEnemy(w, 1, 1, 'basic', 'up')
    placeEnemy(w, 20, 1, 'basic', 'up')
    positionPlayer(w, 5, 12, 'up')
    // 近处低价值 boat（bestPickup 先选它）+ 稍远 shield（safeValuePickup 取代并置1）。
    const boat = makePowerUp(5, 14, 'boat')
    const shield = makePowerUp(2, 15, 'shield')
    w.powerUps.push(boat, shield)
    const cell = vertexForCell(
      w,
      Math.floor((shield.x + shield.w / 2) / CELL),
      Math.floor((shield.y + shield.h / 2) / CELL),
    )
    const goals = inferGoals(w, panelOpts())
    expect(hasPickup(goals, cell)).toBe(true)
  })

  it('锁存的道具消失后立刻释放（不再注入 PICKUP）', () => {
    const w = makeWorld()
    placeEnemy(w, 2, 4, 'basic', 'down')
    positionPlayer(w, 5, 12, 'up')
    const pu = makePowerUp(2, 18, 'shield')
    w.powerUps.push(pu)
    const cell = vertexForCell(
      w,
      Math.floor((pu.x + pu.w / 2) / CELL),
      Math.floor((pu.y + pu.h / 2) / CELL),
    )
    pu.alive = false
    const goals = inferGoals(w, panelOpts([{ type: GOAL_PICKUP, targetKind: 1, slot: 0, cell }]))
    expect(hasPickup(goals)).toBe(false)
  })
})
