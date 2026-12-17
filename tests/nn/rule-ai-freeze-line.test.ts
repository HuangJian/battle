/**
 * 冰冻期 HUNT 走位三契约（2026-12-17 g20 新导出回放）：
 *   ① 已能打到目标 ⇒ 不换位（例外：沿炮口朝目标前进且距离缩短）；
 *   ② 赶路/站位忽略背击侧击优先级，选最快形成火线的落点；
 *   ③ 转弯要先对齐到目标格（避免转向 snap 进砖列），路线可比时优先无砖路线。
 */
import { describe, expect, it } from 'bun:test'
import { GRID } from '../../src/constants'
import type { World } from '../../src/game/World'
import type { StageData } from '../../src/types'
import { GoalController, GOAL_HUNT } from '../../src/ai/rule'
import { inferGoals } from '../../src/ai/rule/auto-goal'
import { Simulation } from '../../src/game/Simulation'
import { clearArena, placeEnemy, seedWorld } from '../helpers'

function makeWorld(): World {
  const tiles: string[] = []
  for (let r = 0; r < GRID; r++) tiles.push('.'.repeat(GRID))
  const stage: StageData = { id: 9933, name: 'freeze-line arena', tiles, enemies: ['basic'] }
  const world = seedWorld(19)
  world.state = 'playing'
  world.loadStageData(stage, 0)
  clearArena(world)
  world.spawnQueue = []
  world.tanks = []
  const p = world.player!
  p.spawnTimer = 0
  p.shieldTimer = 0
  p.nextFireInterval = 800
  p.lastFire = -9999
  p.lastTurnMs = -1_000_000
  world.baseMaxHp = 120
  world.baseHp = 70
  return world
}

function runTicks(w: World, ctl: GoalController, n: number, onTick?: () => void): void {
  const sim = new Simulation(w, ctl)
  for (let i = 0; i < n; i++) {
    sim.tick()
    ctl.endFrame()
    for (const _e of w.consumeEvents()) {
      /* drain */
    }
    onTick?.()
    if (w.state !== 'playing') break
  }
}

describe('Rule AI 冰冻期 HUNT 走位', () => {
  it('已能横向打到目标时选择当前格不换位，并保持火线输出', () => {
    const w = makeWorld()
    const p = w.player!
    p.x = 160
    p.y = 0
    p.dir = 'right'
    const e = placeEnemy(w, 0, 0, 'basic', 'down')
    const hp0 = e.hp
    w.freezeTimer = 5000
    const ctl = new GoalController(w, { replanEvery: 30 })
    expect(ctl.chooseStance(p, e)).toEqual({ col: 10, row: 0 })
    const goals = inferGoals(w, { pickupRadius: 0, ringDanger: -1, shoot: false })
    expect(goals.some((g) => g.type === GOAL_HUNT && g.trackId === e.id)).toBe(true)
    ctl.setGoals(goals)
    runTicks(w, ctl, 90)
    expect(p.y).toBe(0)
    expect(e.hp).toBeLessThan(hp0)
  })

  it('冰冻期站位忽略背/侧击优先级，选最近可开火落点（西 1 格即覆盖）', () => {
    const w = makeWorld()
    const p = w.player!
    p.x = 4 * 16
    p.y = 10 * 16
    p.dir = 'up'
    const e = placeEnemy(w, 2, 2, 'basic', 'left')
    e.x = 40 // 敌方横带 40..72；玩家列 4 中轴 80 打不到，列 3 中轴 64 可打
    w.freezeTimer = 5000
    const ctl = new GoalController(w, { replanEvery: 30 })
    expect(ctl.chooseStance(p, e)).toEqual({ col: 3, row: 10 })
  })

  it('冰冻期转弯先对齐全格：多向西半格再转南，避免朝砖开火浪费冷却', () => {
    const w = makeWorld()
    const p = w.player!
    p.x = 86.1
    p.y = 192
    p.dir = 'left'
    // 复刻 g20 k=312 结构：砖列在右侧，提前转向 snap 回砖列就会打砖。
    for (const r of [14, 15]) {
      w.tileMap.grid[r]![6] = 'brick'
      w.tileMap.grid[r]![7] = 'brick'
    }
    const e = placeEnemy(w, 4, 20, 'basic', 'down')
    const hp0 = e.hp
    w.freezeTimer = 5000
    const ctl = new GoalController(w, { replanEvery: 30 })
    const goals = inferGoals(w, { pickupRadius: 0, ringDanger: -1, shoot: false })
    expect(goals.some((g) => g.type === GOAL_HUNT && g.trackId === e.id)).toBe(true)
    ctl.setGoals(goals)
    let turnDownX = Infinity
    runTicks(w, ctl, 100, () => {
      if (p.dir === 'down' && turnDownX === Infinity) turnDownX = p.x
    })
    expect(turnDownX).toBeLessThanOrEqual(72)
    expect(e.hp).toBeLessThan(hp0)
  })
})
