/**
 * hard-s34-base-l3-t76-seed43895779 回归（2026-12-27）：
 *   · t4446 玩家 x=157.1 沿 row8 东行，A* 路径首步 down；转向时引擎把 x snap 到 160，
 *     炮口带压 col10 row11 砖被挡死。应继续东行到 x≥168（snap→176）再转南背击 col12 敌车。
 *   · 转弯前路径决策必须按转向后 snap 位置的火线/障碍判命中，不能用转向前的车身/炮口位置。
 */
import { describe, expect, it } from 'bun:test'
import { GRID, TICK_MS } from '../../src/constants'
import type { StageData, Tank } from '../../src/types'
import type { World } from '../../src/game/World'
import { clearArena, placeEnemy, seedWorld } from '../helpers'
import { GoalController, GOAL_HUNT } from '../../src/ai/rule'
import { tankCell } from '../../src/ai/rule/core/grid'
import { matchKeyOf } from '../../src/ai/rule/goal-set'
import { drive } from '../../src/ai/rule/exec/drive'
import { tryDirectFire } from '../../src/ai/rule/exec/fire-control'
import { predictHitTickAt } from '../../src/ai/rule/core/shot-model'

function arena(): StageData {
  const tiles: string[] = []
  for (let r = 0; r < GRID; r++) tiles.push('.'.repeat(GRID))
  return { id: 9976, name: 's34-t76 turn snap arena', tiles, enemies: ['armor'] }
}

function makeWorld(seed = 43895779): World {
  const world = seedWorld(seed)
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
  world.baseHp = 120
  const p = world.player!
  p.spawnTimer = 0
  p.shieldTimer = 0
  p.speed = 1.14
  p.bulletSpeed = 4.5
  p.damage = 105
  p.nextFireInterval = 860.88
  p.lastFire = -1_000_000
  p.lastTurnMs = -1_000_000
  return world
}

function huntToken(enemy: Tank) {
  const c = tankCell(enemy)
  return {
    type: GOAL_HUNT,
    targetKind: 2,
    slot: 1,
    cell: Math.min(24, c.col) + 25 * Math.min(24, c.row),
    matchKey: matchKeyOf(enemy.aiState?.level, false, c.col, c.row),
    trackId: enemy.id,
  }
}

/** t4446 几何：row11 col10 砖挡死 snap col10 的南向炮口；col11 通畅，col12 是南行装甲车。 */
function t4446Setup() {
  const w = makeWorld()
  // 复刻 t4446 网格：col10/9 的砖与 row8 东行通道；col12 是敌车。
  w.tileMap.grid[11]![10] = 'brick'
  w.tileMap.grid[12]![9] = 'brick'
  w.tileMap.grid[12]![10] = 'brick'
  w.tileMap.grid[11]![14] = 'brick'
  w.tileMap.grid[11]![15] = 'brick'
  w.tileMap.rebuildBaseCache()
  const p = w.player!
  p.x = 157.1
  p.y = 128
  p.dir = 'right'
  p.vx = 1.14
  p.vy = 0
  p.moving = true
  // 本拍冷却未好：隔离路径转向时机（不让 tryDirectFire 截停）。
  p.lastFire = w.frame * TICK_MS
  const e = placeEnemy(w, 12, 11, 'armor', 'down')
  e.x = 192
  e.y = 186
  e.speed = 0.9
  e.vx = 0
  e.vy = 0.9
  e.moving = true
  e.hp = 245
  return { w, p, e }
}

function setupDrive(w: World, p: Tank, e: Tank, dirs: Array<'up' | 'down' | 'left' | 'right'>) {
  const ctl = new GoalController(w)
  ctl.setGoals([huntToken(e)])
  ctl.goalCell = { col: 12, row: 13 }
  ctl.path = [...dirs]
  ctl.stanceSelector.state.lastStrategy = 'mid-lane-guard'
  ctl.replanTimer = 999
  ctl.lastCell = tankCell(p)
  ctl.plannedGoalSeq = ctl.goalSeq
  ctl.plannedRevision = w.tileMap.revision
  return ctl
}

describe('s34-t76 转弯后火线/障碍：先东移半格再转南背击', () => {
  it('几何：x157 转南 snap 到 x160 被 col10 砖挡；东移到 x168 后 snap 到 x176 才通', () => {
    const { w, p, e } = t4446Setup()
    expect(predictHitTickAt(w, 160, p.y, p.w, p.h, p.bulletSpeed, e, 'down', true)).toBe(-1)
    expect(
      predictHitTickAt(w, 160, p.y, p.w, p.h, p.bulletSpeed, e, 'down', false, 0, 0, e.vy),
    ).toBe(-1)
    expect(
      predictHitTickAt(w, 176, p.y, p.w, p.h, p.bulletSpeed, e, 'down', false, 0, 0, e.vy),
    ).toBeGreaterThan(0)
  })

  it('t4446：路径首步 down，但 snap 后无火线且东移到下一 snap 有解 ⇒ 继续向东，不提前转南', () => {
    const { w, p, e } = t4446Setup()
    const ctl = setupDrive(w, p, e, ['down', 'right', 'right', 'down', 'down'])
    const out = drive(ctl, p)
    expect(ctl.moveDir).toBe('right')
    expect(out.dir).toBe('right')
  })

  it('对齐后（x=168.1，snap→176 有火线）⇒ 允许转南', () => {
    const { w, p, e } = t4446Setup()
    p.x = 168.1
    const ctl = setupDrive(w, p, e, ['down', 'right', 'right', 'down', 'down'])
    const out = drive(ctl, p)
    expect(ctl.moveDir).toBe('down')
    expect(out.dir).toBe('down')
  })

  it('对照：下一 snap 也无火线解 ⇒ 不拦截路径转向（不过度延迟）', () => {
    const { w, p, e } = t4446Setup()
    // 把 col11 也封成砖：x176 南向仍无火线 ⇒ 不应为了等火线一直东移。
    for (let r = 9; r <= 11; r++) w.tileMap.grid[r]![11] = 'brick'
    w.tileMap.rebuildBaseCache()
    const ctl = setupDrive(w, p, e, ['down', 'right', 'right', 'down', 'down'])
    const out = drive(ctl, p)
    expect(ctl.moveDir).toBe('down')
    expect(out.dir).toBe('down')
  })

  it('收紧：目标横穿（不沿新火线轴）⇒ 不拦转向', () => {
    const { w, p, e } = t4446Setup()
    e.dir = 'right'
    e.vx = 0.9
    e.vy = 0
    e.moving = true
    const ctl = setupDrive(w, p, e, ['down', 'right', 'right', 'down', 'down'])
    const out = drive(ctl, p)
    expect(ctl.moveDir).toBe('down')
    expect(out.dir).toBe('down')
  })

  it('收紧：旧方向前方被砖挡住 ⇒ 不拦转向（避免顶砖拖死）', () => {
    const { w, p, e } = t4446Setup()
    w.tileMap.grid[8]![12] = 'brick'
    w.tileMap.rebuildBaseCache()
    const ctl = setupDrive(w, p, e, ['down', 'right', 'right', 'down', 'down'])
    const out = drive(ctl, p)
    expect(ctl.moveDir).toBe('down')
    expect(out.dir).toBe('down')
  })

  it('收紧：非核心守家策略（pick-stance）⇒ 不拦转向', () => {
    const { w, p, e } = t4446Setup()
    const ctl = setupDrive(w, p, e, ['down', 'right', 'right', 'down', 'down'])
    ctl.stanceSelector.state.lastStrategy = 'pick-stance'
    const out = drive(ctl, p)
    expect(ctl.moveDir).toBe('down')
    expect(out.dir).toBe('down')
  })

  it('收紧：目标沿火线超过 60px（80px 内）⇒ 不拦转向', () => {
    const { w, p, e } = t4446Setup()
    e.y = 196
    const ctl = setupDrive(w, p, e, ['down', 'right', 'right', 'down', 'down'])
    const out = drive(ctl, p)
    expect(ctl.moveDir).toBe('down')
    expect(out.dir).toBe('down')
  })

  it('收紧：目标超过 80px ⇒ 不拦转向', () => {
    const { w, p, e } = t4446Setup()
    e.y = 260
    const ctl = setupDrive(w, p, e, ['down', 'right', 'right', 'down', 'down'])
    const out = drive(ctl, p)
    expect(ctl.moveDir).toBe('down')
    expect(out.dir).toBe('down')
  })

  it('转弯后火线判定：snap 位 x160 无解、x176 有解；引擎先开火后移动，x168 转向拍不幻影开火', () => {
    const { w, p, e } = t4446Setup()
    expect(predictHitTickAt(w, 160, p.y, p.w, p.h, p.bulletSpeed, e, 'down', true)).toBe(-1)
    expect(predictHitTickAt(w, 176, p.y, p.w, p.h, p.bulletSpeed, e, 'down', true)).toBeGreaterThan(
      0,
    )
    p.x = 168.1
    p.lastFire = -1_000_000
    const ctl = setupDrive(w, p, e, ['down', 'right', 'right', 'down', 'down'])
    expect(tryDirectFire(ctl, p, GOAL_HUNT)).toBe(false)
    expect(ctl.firing).toBe(false)
    p.x = 176
    p.dir = 'down'
    expect(tryDirectFire(ctl, p, GOAL_HUNT)).toBe(true)
    expect(ctl.firing).toBe(true)
    expect(ctl.fireAimDir).toBe('down')
  })
})
