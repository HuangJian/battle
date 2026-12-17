/**
 * g106 回放两契约（2026-12-17）：
 *   ① 0:03 转向开火前验证实际提交朝向的弹道能否命中目标，打空/打钢则取消；
 *   ② 0:05 基地残血时「南下转直击」敌车优先于远处 DEFEND 标记车，并驻扎底行封弹道格等它到位。
 */
import { describe, expect, it } from 'bun:test'
import { GRID } from '../../src/constants'
import type { World } from '../../src/game/World'
import type { StageData } from '../../src/types'
import { GoalController, GOAL_HUNT } from '../../src/ai/rule'
import { inferGoals } from '../../src/ai/rule/auto-goal'
import { bottomRowInterceptCell } from '../../src/ai/rule/goal-defend'
import { Simulation } from '../../src/game/Simulation'
import { clearArena, placeEnemy, seedWorld } from '../helpers'

function arenaWorld(baseHp = 120): World {
  const tiles: string[] = []
  for (let r = 0; r < GRID; r++) tiles.push('.'.repeat(GRID))
  const stage: StageData = { id: 9935, name: 'g106-fixes arena', tiles, enemies: ['basic'] }
  const world = seedWorld(23)
  world.state = 'playing'
  world.loadStageData(stage, 0)
  clearArena(world)
  world.spawnQueue = []
  world.tanks = []
  world.enemiesSpawned = 4
  world.enemiesTotal = 20
  world.enemiesRemaining = 4
  const p = world.player!
  p.spawnTimer = 0
  p.shieldTimer = 0
  p.nextFireInterval = 800
  p.lastFire = -9999
  p.lastTurnMs = -1_000_000
  world.baseMaxHp = 120
  world.baseHp = baseHp
  return world
}

describe('Rule AI g106 回放修复', () => {
  it('转向开火：提交朝向下打不到目标/打到钢则取消开火', () => {
    const w = arenaWorld(20)
    const p = w.player!
    p.x = 146
    p.y = 336
    p.dir = 'left'
    p.lastFire = -9999
    // 复刻 g106 环形砖/底行布局：玩家右缘擦到 col11 砖，但向下炮弹带打不到砖/敌人。
    for (let c = 11; c <= 14; c++) w.tileMap.grid[23]![c] = 'brick'
    w.tileMap.grid[24]![11] = 'brick'
    w.tileMap.grid[24]![12] = 'base'
    w.tileMap.grid[24]![13] = 'base'
    w.tileMap.grid[25]![12] = 'base'
    w.tileMap.grid[25]![13] = 'base'
    for (const r of [20, 21, 22, 23]) w.tileMap.grid[r]![6] = 'steel'
    w.tileMap.grid[24]![0] = 'steel'
    w.tileMap.grid[24]![1] = 'steel'
    w.tileMap.grid[25]![0] = 'steel'
    w.tileMap.grid[25]![1] = 'steel'

    const target = placeEnemy(w, 7, 24, 'basic', 'left')
    target.hp = 145
    const far = placeEnemy(w, 1, 22, 'basic', 'down')
    far.hp = 350
    const up1 = placeEnemy(w, 5, 12, 'basic', 'up')
    up1.hp = 250
    const up2 = placeEnemy(w, 1, 12, 'basic', 'up')
    up2.hp = 250

    const goals = inferGoals(w, { pickupRadius: 0, ringDanger: -1, shoot: false })
    expect(goals.some((g) => g.type === GOAL_HUNT && g.trackId === target.id)).toBe(true)
    const ctl = new GoalController(w, { replanEvery: 30 })
    ctl.setGoals(goals)
    const sim = new Simulation(w, ctl)
    // 找到首拍请求转向 down 且若无门会开火的时刻：预期被取消（无子弹/不 firing）。
    let turnedDownWhileFiring = false
    for (let i = 0; i < 5; i++) {
      sim.tick()
      ctl.endFrame()
      for (const _e of w.consumeEvents()) {
        /* drain */
      }
      if (ctl.isFiring() && ctl.getMoveDirection() === 'down' && p.dir !== 'left') {
        turnedDownWhileFiring = true
      }
    }
    expect(turnedDownWhileFiring).toBe(false)
    expect(w.bullets.some((b) => b.isPlayer)).toBe(false)
  })

  it('基地残血：南下转直击优先于远处 DEFEND 标记车，并驻扎底行封弹道格', () => {
    const w = arenaWorld(20)
    const p = w.player!
    p.x = 8 * 16
    p.y = 24 * 16
    p.dir = 'left'
    // 复刻 g106 结构：环墙砖 + col11 可直射列 + col12-17 钢墙（远处顶部出生车只满足
    // onFiringPosition 邻接 c2，但自身列被钢封死不构成南下直击）。
    for (let c = 11; c <= 14; c++) w.tileMap.grid[23]![c] = 'brick'
    w.tileMap.grid[24]![11] = 'brick'
    w.tileMap.grid[24]![12] = 'base'
    w.tileMap.grid[24]![13] = 'base'
    w.tileMap.grid[25]![12] = 'base'
    w.tileMap.grid[25]![13] = 'base'
    for (const r of [12, 13]) for (let c = 12; c <= 17; c++) w.tileMap.grid[r]![c] = 'steel'
    const farSpawn = placeEnemy(w, 12, 0, 'basic', 'down')
    farSpawn.spawnTimer = 0
    const south = placeEnemy(w, 4, 10, 'basic', 'down')
    const goals = inferGoals(w, { pickupRadius: 0, ringDanger: -1, shoot: false })
    const primary = goals.find((g) => g.type === GOAL_HUNT)
    expect(primary?.trackId).toBe(south.id)
    const ctl = new GoalController(w, { replanEvery: 30 })
    const stance = ctl.chooseStance(p, south)
    const block = bottomRowInterceptCell(w, p, south)
    expect(block).not.toBeNull()
    expect(block!.row).toBeGreaterThanOrEqual(GRID - 2)
    expect(stance).toEqual(block)
  })
})
