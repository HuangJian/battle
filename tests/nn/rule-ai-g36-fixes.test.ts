/**
 * g36-t2000-rule-takeoff 三个问题的确定性回归（2026-12-17 用户口径）：
 *   ① 有南下转直击敌车（downLaneFiringThreat）时：不进入 SHOOT、主 HUNT 优先它、
 *      不捡非高防守价值道具（DEFEND 期只捡安全可达且 ≤12 格的 freeze/bomb/fence/emp）。
 *   ② DEFEND 期只捡安全可达且 ≤12 格的高防守价值道具（star 等中价值不捡）。
 *   ③ 玩家与目标敌车错开半行、能击中且不自毁环墙（敌弹被环墙挡住）⇒ 保持当前格，
 *      且路径/开火不得拆自家环墙砖。
 */
import { describe, expect, it } from 'bun:test'
import { CELL, GRID } from '../../src/constants'
import type { StageData } from '../../src/types'
import { World } from '../../src/game/World'
import { clearArena, makePowerUp, placeEnemy, seedWorld } from '../helpers'
import { RING_CELLS } from '../../src/utils/base-ring'
import { vertexForCell } from '../../src/ai/rule/freeze'
import { inferGoals } from '../../src/ai/rule/auto-goal'
import { GoalController } from '../../src/ai/rule'
import { GOAL_DEFEND, GOAL_HUNT, GOAL_PICKUP, GOAL_SHOOT } from '../../src/ai/rule/types'
import { matchKeyOf } from '../../src/ai/rule/goal-set'
import { centerCell, ownBaseBlocked, tankCell, tankLaneCoversCell } from '../../src/ai/rule/grid'
import { interceptTickAt } from '../../src/ai/rule/aim'
import { downLaneFiringThreat } from '../../src/ai/rule/defend-threat'
import { safeDefendPickup } from '../../src/ai/rule/goal-pickup'
import { chooseAim } from '../../src/ai/rule/pathing'
import type { Cell } from '../../src/utils/pathfind'

function arena(): StageData {
  const tiles: string[] = []
  for (let r = 0; r < GRID; r++) tiles.push('.'.repeat(GRID))
  return { id: 9936, name: 'g36 fixes arena', tiles, enemies: ['basic'] }
}

function makeWorld(): World {
  const world = seedWorld(36)
  world.state = 'playing'
  world.loadStageData(arena(), 0)
  clearArena(world)
  world.spawnQueue = []
  world.tanks = []
  world.enemiesSpawned = 0
  world.enemiesTotal = 99
  world.enemiesRemaining = 99
  // 与 g36 接管点（hard 难度 baseHp=70/120）同口径：南下紧迫威胁门要求基地已受损且 ≤70。
  world.baseMaxHp = 120
  world.baseHp = 70
  const p = world.player!
  p.spawnTimer = 0
  p.shieldTimer = 0
  p.x = 3 * CELL
  p.y = 20 * CELL
  p.dir = 'up'
  p.nextFireInterval = 400
  p.lastFire = -9999
  return world
}

function addRingBricks(world: World): void {
  for (const c of RING_CELLS) world.tileMap.grid[c.row]![c.col] = 'brick'
  world.tileMap.rebuildBaseCache()
}

const SHOOT_OPTS = {
  shoot: true,
  shootStand: true,
  shootAfterTick: 0,
  shootEndgameOff: 0,
  shootQuietBase: 12,
  shootStandMaxBase: 16,
  shootPressureMax: 0,
  shootPressureBand: 40,
}

describe('g36 ① 南下转直击敌车：不进 SHOOT、主 HUNT 优先、拾取收口', () => {
  it('有南下转直击敌车 ⇒ 不出 SHOOT，主 HUNT 指向它', () => {
    const w = makeWorld()
    // col 6 朝下：一路到底行无钢、底行向右可直达基地 ⇒ downLaneFiringThreat
    const south = placeEnemy(w, 6, 5, 'basic', 'down')
    expect(downLaneFiringThreat(w, south)).toBe(true)
    const goals = inferGoals(w, { ...SHOOT_OPTS, ringDanger: -1 })
    expect(goals.map((g) => g.type)).not.toContain(GOAL_SHOOT)
    const hunt = goals.find((g) => g.type === GOAL_HUNT)
    expect(hunt?.trackId).toBe(south.id)
  })

  it('南下转直击敌车存在时：star 不捡、≤12 格安全 bomb 可捡（priority=1）', () => {
    const w = makeWorld()
    placeEnemy(w, 6, 5, 'basic', 'down')
    w.powerUps.push(makePowerUp(4, 18, 'star')) // 距玩家 4 格（中价值）
    const noBomb = inferGoals(w, { ...SHOOT_OPTS, ringDanger: -1 })
    expect(noBomb.map((g) => g.type)).not.toContain(GOAL_PICKUP)
    w.powerUps.push(makePowerUp(1, 17, 'bomb'))
    const withBomb = inferGoals(w, { ...SHOOT_OPTS, ringDanger: -1 })
    const pk = withBomb.find((g) => g.type === GOAL_PICKUP)
    expect(pk?.priority).toBe(1)
    expect(pk?.cell).toBe(vertexForCell(w, 2, 18))
  })
})

describe('g36 ② DEFEND 期只捡安全可达且 ≤12 格的高防守价值道具', () => {
  it('safeDefendPickup：只收 freeze/bomb/fence/emp；star 不收；>12 格不收；敌火线路径不收', () => {
    const w = makeWorld()
    const p = w.player!
    w.powerUps.push(makePowerUp(4, 18, 'star'))
    expect(safeDefendPickup(w, p, 12, 12)).toBeNull()
    w.powerUps.push(makePowerUp(4, 17, 'bomb'))
    expect(safeDefendPickup(w, p, 12, 12)?.type).toBe('bomb')
    // 13 格外 freeze 不在半径内
    w.powerUps.push(makePowerUp(4, 7, 'freeze'))
    expect(safeDefendPickup(w, p, 12, 12)?.type).toBe('bomb')
    // 安全路径被敌车炮口覆盖 ⇒ 拒绝：把 bomb 放进敌车向下的火线列
    const w2 = makeWorld()
    const p2 = w2.player!
    placeEnemy(w2, 4, 5, 'basic', 'down')
    w2.powerUps.push(makePowerUp(4, 19, 'bomb'))
    expect(safeDefendPickup(w2, p2, 12, 12)).toBeNull()
  })

  it('时间预测安全门：出生闪烁期敌车落地后火线覆盖路线 ⇒ 拒绝；离开/转向后允许', () => {
    const w = makeWorld()
    const p = w.player!
    w.powerUps.push(makePowerUp(1, 16, 'bomb')) // 中心 (2,17)，距玩家 6 格
    const e = placeEnemy(w, 6, 17, 'basic', 'left')
    e.spawnTimer = 500 // ~30 拍后落地；落地后朝左火线覆盖路线 row 17/18
    expect(safeDefendPickup(w, p, 12, 12)).toBeNull()
    e.dir = 'up'
    e.y = 2 * CELL
    expect(safeDefendPickup(w, p, 12, 12)?.type).toBe('bomb')
  })

  it('DEFEND 期：star 不进 PICKUP；bomb 进 PICKUP 且 priority=1', () => {
    const w = makeWorld()
    // 基地裸奔弹道上的车（(12,18) 朝下）⇒ DEFEND
    const enemy = placeEnemy(w, 12, 18, 'fast', 'down')
    w.powerUps.push(makePowerUp(4, 18, 'star'))
    const starOnly = inferGoals(w, { ...SHOOT_OPTS, ringDanger: -1 })
    expect(starOnly.map((g) => g.type)).toContain(GOAL_DEFEND)
    expect(starOnly.map((g) => g.type)).not.toContain(GOAL_PICKUP)
    expect(starOnly.find((g) => g.type === GOAL_HUNT)?.trackId).toBe(enemy.id)
    w.powerUps.push(makePowerUp(1, 17, 'bomb'))
    const withBomb = inferGoals(w, { ...SHOOT_OPTS, ringDanger: -1 })
    const pk = withBomb.find((g) => g.type === GOAL_PICKUP)
    expect(pk?.priority).toBe(1)
    expect(pk?.cell).toBe(vertexForCell(w, 2, 18))
  })
})

describe('g36 ③ 错开半行原地输出 + 不自毁环墙', () => {
  it('当前格能安全命中（敌弹被环墙挡住）⇒ chooseStance 保持当前格；下移一行会打环墙', () => {
    const w = makeWorld()
    addRingBricks(w)
    const p = w.player!
    p.x = 98
    p.y = 336
    p.dir = 'right'
    const enemy = placeEnemy(w, 21, 22, 'basic', 'left')
    enemy.x = 341
    enemy.y = 352
    enemy.vx = -1.04
    enemy.vy = 0
    enemy.spawnTimer = 0
    // 当前格能打中敌车；弹道不撞环墙
    expect(
      interceptTickAt(w, p.x + p.w / 2, p.y + p.h / 2, p.bulletSpeed, enemy, 'right') >= 0,
    ).toBe(true)
    expect(ownBaseBlocked(w, p, 'right')).toBe(false)
    // 敌车朝左的炮火被环墙（row 23）挡住打不到玩家
    expect(
      interceptTickAt(
        w,
        enemy.x + enemy.w / 2,
        enemy.y + enemy.h / 2,
        enemy.bulletSpeed,
        p,
        'left',
        true,
      ) >= 0,
    ).toBe(false)

    const ctl = new GoalController(w, {})
    const ec = centerCell(enemy)
    ctl.setGoals([
      {
        type: GOAL_HUNT,
        targetKind: 2,
        slot: 1,
        cell: Math.min(24, ec.col) + 25 * Math.min(24, ec.row),
        matchKey: matchKeyOf(enemy.aiState?.level, false, ec.col, ec.row),
        trackId: enemy.id,
        defend: true,
      },
    ])
    expect(ctl.chooseStance(p, enemy)).toEqual(tankCell(p))

    // 下移一行（y=352）后炮口进 row 23 ⇒ 会打环墙（不应原地输出）
    p.y = 352
    expect(ownBaseBlocked(w, p, 'right')).toBe(true)
    const hold = ctl.chooseStance(p, enemy)
    expect(hold === null || hold.col !== tankCell(p).col || hold.row !== tankCell(p).row).toBe(true)
  })

  it('tankLaneCoversCell：6px 弹丸带跨 row22/23，环墙砖挡住才算安全；无环墙则覆盖', () => {
    const w = makeWorld()
    addRingBricks(w)
    const p = w.player!
    p.x = 98
    p.y = 336
    // 敌车 (341,352) 朝左：弹丸带 y=365..371 跨 row22/23，被 row23 环墙砖挡住
    expect(tankLaneCoversCell(w, 341, 352, 32, 32, 'left', { col: 7, row: 22 })).toBe(false)
    for (const c of RING_CELLS) {
      if (c.row === 23) w.tileMap.grid[c.row]![c.col] = 'empty'
    }
    w.tileMap.rebuildBaseCache()
    expect(tankLaneCoversCell(w, 341, 352, 32, 32, 'left', { col: 7, row: 22 })).toBe(true)
  })

  it('原地守位不硬性保持：有其它更紧急基地威胁 / 敌弹没被挡住 ⇒ 不返回当前格', () => {
    const w = makeWorld()
    addRingBricks(w)
    const p = w.player!
    p.x = 98
    p.y = 336
    p.dir = 'right'
    const enemy = placeEnemy(w, 21, 22, 'basic', 'left')
    enemy.x = 341
    enemy.y = 352
    enemy.vx = -1.04
    enemy.vy = 0
    enemy.spawnTimer = 0
    const ctl = new GoalController(w, {})
    const ec = centerCell(enemy)
    ctl.setGoals([
      {
        type: GOAL_HUNT,
        targetKind: 2,
        slot: 1,
        cell: Math.min(24, ec.col) + 25 * Math.min(24, ec.row),
        matchKey: matchKeyOf(enemy.aiState?.level, false, ec.col, ec.row),
        trackId: enemy.id,
        defend: true,
      },
    ])
    expect(ctl.chooseStance(p, enemy)).toEqual(tankCell(p))
    // 另一辆敌车已能直射基地/环墙 ⇒ 不原地守（交回常规站位/目标层）
    placeEnemy(w, 12, 18, 'fast', 'down')
    const other = ctl.chooseStance(p, enemy)
    expect(other).not.toEqual(tankCell(p))
    // 没有环墙遮挡（敌弹能打到玩家）⇒ 不原地守
    const w2 = makeWorld()
    const p2 = w2.player!
    p2.x = 98
    p2.y = 336
    const e2 = placeEnemy(w2, 21, 22, 'basic', 'left')
    e2.x = 341
    e2.y = 352
    e2.vx = -1.04
    e2.vy = 0
    e2.spawnTimer = 0
    const ctl2 = new GoalController(w2, {})
    ctl2.setGoals([
      {
        type: GOAL_HUNT,
        targetKind: 2,
        slot: 1,
        cell: Math.min(24, ec.col) + 25 * Math.min(24, ec.row),
        matchKey: matchKeyOf(e2.aiState?.level, false, ec.col, ec.row),
        trackId: e2.id,
        defend: true,
      },
    ])
    expect(ctl2.chooseStance(p2, e2)).not.toEqual(tankCell(p2))
  })

  it('ownBaseBlocked：敌车挡在环墙前 ⇒ 不算自伤；A* 路径不穿活环墙砖', () => {
    const w = makeWorld()
    addRingBricks(w)
    const p = w.player!
    // 玩家 (12,19) 朝下：环墙在 row 23；敌车挡在 row 21 先挨弹 ⇒ 允许开火
    p.x = 12 * CELL
    p.y = 19 * CELL
    p.dir = 'down'
    expect(ownBaseBlocked(w, p, 'down')).toBe(true)
    const blocker = placeEnemy(w, 12, 21, 'basic', 'up')
    blocker.spawnTimer = 0
    expect(ownBaseBlocked(w, p, 'down')).toBe(false)

    // 路径：从 (12,20) 到 (18,23) 不得穿过环墙砖所在 2×2 足迹
    const from: Cell = { col: 12, row: 20 }
    const to: Cell = { col: 18, row: 23 }
    const path = chooseAim(w, from, to, false, true, null, null)
    expect(path).not.toBeNull()
    let c = from.col
    let r = from.row
    const ringSet = new Set(RING_CELLS.map((x) => x.col + ',' + x.row))
    for (const d of path!) {
      if (d === 'left') c -= 1
      else if (d === 'right') c += 1
      else if (d === 'up') r -= 1
      else r += 1
      for (let dr = 0; dr <= 1; dr++) {
        for (let dc = 0; dc <= 1; dc++) {
          expect(ringSet.has(c + dc + ',' + (r + dr))).toBe(false)
        }
      }
    }
  })
})
