/**
 * g35-t2000-rule-takeoff 两个问题的确定性回归用例（2026-12-18）：
 *   ① 清场阶段（剩余敌车 ≤3）目标未直射基地时，即使带 DEFEND 标记也优先背击/侧击；
 *      护盾/冰冻生效期间例外（不强制侧翼）。
 *   ② 非 DEFEND 阶段按地图上炮弹方向与速度判定安全切入：会被击中的轨迹/格子判危险，
 *      冰冻（敌车不能开火）期间不预测下一发。
 */
import { describe, expect, it } from 'bun:test'
import { CELL, GRID, type Direction } from '../../src/constants'
import type { StageData } from '../../src/types'
import type { World } from '../../src/game/World'
import { clearArena, makeBullet, placeEnemy, positionPlayer, seedWorld } from '../helpers'
import { GoalController, GOAL_HUNT } from '../../src/ai/rule'
import { hitFaceScore } from '../../src/ai/rule/aim'
import { cellWouldBeHit, stepWouldBeHit } from '../../src/ai/rule/threat'

function arena(): StageData {
  const tiles: string[] = []
  for (let r = 0; r < GRID; r++) tiles.push('.'.repeat(GRID))
  return { id: 9935, name: 'g35 fixes arena', tiles, enemies: ['basic'] }
}

function makeWorld(): World {
  const world = seedWorld(35)
  world.state = 'playing'
  world.loadStageData(arena(), 0)
  clearArena(world)
  world.spawnQueue = []
  world.tanks = []
  world.enemiesSpawned = 0
  world.enemiesTotal = 1
  world.enemiesRemaining = 1
  world.player!.spawnTimer = 0
  world.player!.shieldTimer = 0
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

describe('g35 replay fixes', () => {
  it('问题1：终局非直射基地目标 + DEFEND 标记 ⇒ 选背/侧击站位', () => {
    const w = makeWorld()
    const p = w.player!
    positionPlayer(w, 5, 14, 'down')
    const e = placeEnemy(w, 14, 16, 'basic', 'left')
    e.vx = -1
    e.vy = 0
    e.speed = 1.1
    const ctl = new GoalController(w, {})
    ctl.setGoals([
      {
        type: GOAL_HUNT,
        targetKind: 2,
        slot: 1,
        defend: true,
        trackId: e.id,
        cell: 14 + 25 * 16,
      },
    ])
    const st = ctl.chooseStance(p, e)
    expect(st).not.toBeNull()
    expect(faceFromStance(w, e, st!)).toBeGreaterThanOrEqual(2)

    // 关掉开关 = 旧行为（DEFEND 守位正面错开位）。
    const off = new GoalController(w, { endgameFlank: false })
    off.setGoals([
      { type: GOAL_HUNT, targetKind: 2, slot: 1, defend: true, trackId: e.id, cell: 14 + 25 * 16 },
    ])
    const old = off.chooseStance(p, e)
    expect(old).not.toBeNull()
    expect(faceFromStance(w, e, old!)).toBeLessThan(2)
  })

  it('问题1例外：护盾/冰冻生效时不强制侧翼', () => {
    for (const mode of ['shield', 'freeze'] as const) {
      const w = makeWorld()
      const p = w.player!
      positionPlayer(w, 5, 14, 'down')
      const e = placeEnemy(w, 14, 16, 'basic', 'left')
      e.vx = -1
      e.vy = 0
      e.speed = 1.1
      if (mode === 'shield') p.shieldTimer = 1000
      else w.freezeTimer = 100
      const ctl = new GoalController(w, {})
      ctl.setGoals([
        {
          type: GOAL_HUNT,
          targetKind: 2,
          slot: 1,
          defend: true,
          trackId: e.id,
          cell: 14 + 25 * 16,
        },
      ])
      const st = ctl.chooseStance(p, e)
      expect(st).not.toBeNull()
      expect(faceFromStance(w, e, st!)).toBeLessThan(2)
    }
  })

  it('问题2：按炮弹方向与速度判定安全切入格', () => {
    const w = makeWorld()
    const p = w.player!
    positionPlayer(w, 8, 14, 'up')
    const e = placeEnemy(w, 12, 14, 'basic', 'left')
    e.nextFireInterval = 1000
    e.lastFire = -1_000_000

    // 敌车正左方同一行：下一发会在玩家停留窗口内命中 ⇒ 危险。
    expect(cellWouldBeHit(w, p, 8, 14, 0, 16)).toBe(true)
    // 上一行（y 不重叠）⇒ 安全。
    expect(cellWouldBeHit(w, p, 8, 12, 0, 16)).toBe(false)
    // 冰冻期敌车不能开火，且无在飞弹 ⇒ 安全。
    w.freezeTimer = 100
    expect(cellWouldBeHit(w, p, 8, 14, 0, 16)).toBe(false)
  })

  it('问题2：迈步方向不同 ⇒ 仅为会撞上在飞弹的方向判危险', () => {
    const w = makeWorld()
    const p = w.player!
    positionPlayer(w, 8, 13, 'down')
    p.speed = 1.1
    // 在飞弹从右向左飞，轨道穿过玩家下半身；向下会被撞上，向上错开。
    w.bullets.push(
      makeBullet({
        x: 170,
        y: 237,
        dir: 'left',
        speed: 4,
        alive: true,
        isPlayer: false,
        allegiance: 'enemy',
      }),
    )
    expect(stepWouldBeHit(w, p, 'down')).toBe(true)
    expect(stepWouldBeHit(w, p, 'up')).toBe(false)
  })
})
