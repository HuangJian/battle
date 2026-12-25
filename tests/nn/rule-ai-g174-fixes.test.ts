/**
 * g174-t2000-rule-takeoff 录像回归用例（2026-12-20）：
 *   ① 冰面惯性：玩家在冰面上带着向上速度请求向左转时，旧轴会继续滑行并在一拍后
 *      轴锁翻转（y snap 到格线）滑入敌方横穿弹道；`stepWouldBeHit` 必须按引擎的
 *      冰面速度衰减 + 轴锁 + snap 预测轨迹，判定向左会被击中、向下刹车安全。
 *   ② 清场阶段（敌数 ≤3）非 DEFEND：敌车在地图中部横穿时，执行器不得让玩家沿冰面
 *      滑进其前进炮口火线；会滑入火线的方向改走安全方向（向下刹车）。
 *   ③ 清场阶段（敌数 ≤3）非 DEFEND：玩家位于横穿敌车前进方向一侧且靠近其火线轴线时，
 *      站位选侧击位（不选需要横切正面的背击位）。
 *   ④ 非清场空间目标：冰面转向仍沿旧轴滑入在飞弹弹道 ⇒ safeStep 按轨迹改走安全方向。
 *   ⑤ 非清场 DEFEND HUNT：敌车装填冷却中也按冰面滑行轨迹避其前进火线（保留单非 power
 *      敌车 soloDuelAdvantage 火力优势豁免；非 DEFEND 侧/背站位不因推测火线打断追击）。
 */
import { describe, expect, it } from 'bun:test'
import { CELL, GRID, type Direction } from '../../src/constants'
import type { StageData } from '../../src/types'
import type { World } from '../../src/game/World'
import { clearArena, makeBullet, placeEnemy, seedWorld } from '../helpers'
import { GoalController, GOAL_HUNT } from '../../src/ai/rule'
import { hitFaceScore } from '../../src/ai/rule/aim'
import { safeStep } from '../../src/ai/rule/predict/safe-entry'
import { stepEntersEnemyFireLane, stepWouldBeHit } from '../../src/ai/rule/threat'

function arena(): StageData {
  const tiles: string[] = []
  for (let r = 0; r < GRID; r++) tiles.push('.'.repeat(GRID))
  return { id: 9974, name: 'g174 fixes arena', tiles, enemies: ['basic'] }
}

function makeWorld(): World {
  const world = seedWorld(174)
  world.state = 'playing'
  world.loadStageData(arena(), 0)
  clearArena(world)
  world.spawnQueue = []
  world.tanks = []
  world.enemiesSpawned = 0
  world.enemiesTotal = 1
  world.enemiesRemaining = 1
  world.baseMaxHp = 120
  world.baseHp = 120
  // g174 中部冰面（rows 11..18, cols 8..20）。
  for (let r = 11; r <= 18; r++) {
    for (let c = 8; c <= 20; c++) world.tileMap.grid[r]![c] = 'ice'
  }
  const p = world.player!
  p.spawnTimer = 0
  p.shieldTimer = 0
  p.x = 14 * CELL
  p.y = 15.1 * CELL
  p.w = 32
  p.h = 32
  p.dir = 'up'
  p.prevMoveDir = 'up'
  p.lastTurnMs = -1_000_000
  p.speed = 0.96
  p.vx = 0
  p.vy = -0.96
  p.moving = true
  p.nextFireInterval = 810
  p.lastFire = -1_000_000
  return world
}

function faceFromStance(
  world: World,
  enemy: ReturnType<typeof placeEnemy>,
  cell: { col: number; row: number },
): number {
  const p = world.player!
  const sx = cell.col * CELL + CELL
  const sy = cell.row * CELL + CELL
  const dx = enemy.x + enemy.w / 2 - sx
  const dy = enemy.y + enemy.h / 2 - sy
  const dir: Direction =
    Math.abs(dx) > Math.abs(dy) ? (dx > 0 ? 'right' : 'left') : dy > 0 ? 'down' : 'up'
  return hitFaceScore(p, enemy, dir)
}

describe('g174 replay fixes', () => {
  it('① 冰面滑行：向左转仍沿旧轴滑入横穿弹道 ⇒ stepWouldBeHit 判危，向下刹车安全', () => {
    const w = makeWorld()
    const p = w.player!
    // 敌车从左侧沿 row13 横穿，弹带 y=221..227；在 t≈21 拍到玩家列。
    w.bullets.push(
      makeBullet({
        x: 9 * CELL,
        y: 221,
        dir: 'right',
        speed: 4,
        alive: true,
        isPlayer: false,
        allegiance: 'enemy',
      }),
    )
    expect(stepWouldBeHit(w, p, 'left')).toBe(true)
    expect(stepWouldBeHit(w, p, 'down')).toBe(false)
  })

  it('② 清场非 DEFEND：敌人炮口停火冷却中，执行器也不向会滑入其前进火线的方向走', () => {
    const w = makeWorld()
    const e = placeEnemy(w, 8, 13, 'power', 'right')
    e.vx = 0.89
    e.vy = 0
    e.speed = 0.89
    e.moving = true
    e.nextFireInterval = 900
    e.lastFire = w.frame * 16 // 刚开过火：冷却远超 28 拍
    const ctl = new GoalController(w, { replanEvery: 30 })
    ctl.setGoals([
      {
        type: GOAL_HUNT,
        targetKind: 2,
        slot: 1,
        trackId: e.id,
        cell: 8 + 25 * 13,
      },
    ])
    expect(ctl.getMoveDirection()).toBe('down')
  })

  it('③ 清场非 DEFEND：玩家在横穿敌车前方且靠近其火线轴线 ⇒ 选侧击位而非横切背击位', () => {
    const w = makeWorld()
    const p = w.player!
    const e = placeEnemy(w, 8, 13, 'power', 'right')
    e.vx = 0.89
    e.vy = 0
    e.speed = 0.89
    e.moving = true
    const ctl = new GoalController(w, { replanEvery: 30 })
    ctl.setGoals([
      {
        type: GOAL_HUNT,
        targetKind: 2,
        slot: 1,
        trackId: e.id,
        cell: 8 + 25 * 13,
      },
    ])
    const st = ctl.chooseStance(p, e)
    expect(st).not.toBeNull()
    expect(faceFromStance(w, e, st!)).toBe(2)
  })

  it('④ 非清场空间目标移动：safeStep 也要按冰面滑行轨迹避开在飞弹', () => {
    const w = makeWorld()
    w.enemiesTotal = 10
    w.enemiesRemaining = 10
    const p = w.player!
    w.bullets.push(
      makeBullet({
        x: 9 * CELL,
        y: 221,
        dir: 'right',
        speed: 4,
        alive: true,
        isPlayer: false,
        allegiance: 'enemy',
      }),
    )
    expect(stepWouldBeHit(w, p, 'left')).toBe(true)
    const dir = safeStep(w, p, 'left', {
      goalCell: { col: 6, row: 15 },
      threatStepWindow: 5,
      muzzleGate: false,
      muzzleGateMinRing: 0,
      muzzleGateTicks: 0,
      shielded: false,
    })
    expect(dir).toBe('down')
  })

  it('⑤ 非清场 DEFEND HUNT：执行器也要按冰面滑行轨迹避火线', () => {
    for (const defend of [true]) {
      const w = makeWorld()
      w.enemiesTotal = 10
      w.enemiesRemaining = 10
      const p = w.player!
      const e = placeEnemy(w, 8, 13, 'power', 'right')
      e.vx = 0.89
      e.vy = 0
      e.speed = 0.89
      e.moving = true
      e.nextFireInterval = 900
      e.lastFire = w.frame * 16
      const ctl = new GoalController(w, { replanEvery: 30 })
      ctl.setGoals([
        {
          type: GOAL_HUNT,
          targetKind: 2,
          slot: 1,
          defend,
          trackId: e.id,
          cell: 8 + 25 * 13,
        },
      ])
      const dir = ctl.getMoveDirection()
      expect(dir).toBe('down')
      if (dir) {
        expect(stepWouldBeHit(w, p, dir)).toBe(false)
        expect(stepEntersEnemyFireLane(w, p, dir)).toBe(false)
      }
    }
  })
})
