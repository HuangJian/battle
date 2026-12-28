/**
 * g24-t2000-rule-takeoff.replay 五个问题的确定性回归用例（2026-12-19）：
 *   ① 敌人炮口/炮弹按 2×2 足迹 + 6px 弹丸体积判定（中心格不算、车体边缘压线算）；
 *   ② 已有在飞弹会击中本拍落点时禁止移动（原地也中弹时放行；封基地弹道例外）；
 *   ③ 与基地无交叉列、向北远离且前方 ≥4 格空的 DEFEND 目标可暂时移除（star priority=1）；
 *   ④ 单个非 power 敌车 ⇒ 有火力优势（对枪、不残血缩回；power 仍缩回）；
 *   ⑤ 同一行/列 ≥2 个敌车炮口覆盖 ⇒ 横向脱离到覆盖数更低的格。
 */
import { describe, expect, it } from 'bun:test'
import { CELL, GRID } from '../../src/constants'
import type { StageData } from '../../src/types'
import { World } from '../../src/game/World'
import { Simulation } from '../../src/game/Simulation'
import {
  clearArena,
  makeBullet,
  makePowerUp,
  placeEnemy,
  positionPlayer,
  seedWorld,
} from '../helpers'
import { inferGoals } from '../../src/ai/rule/auto-goal'
import {
  defendThreats,
  isDefendThreat,
  isRetreatingHarmlessDefendTarget,
} from '../../src/ai/rule/defend-threat'
import {
  enemyLaneCovers,
  enemyLaneCoversBox,
  existingBulletWouldHitStay,
  existingBulletWouldHitStep,
  laneCoverCountOnBox,
  multiLaneEscapeDir,
} from '../../src/ai/rule/threat'
import { soloDuelAdvantage } from '../../src/ai/rule/predict/stance-eval'
import {
  GOAL_DEFEND,
  GOAL_HUNT,
  GOAL_NAVIGATE,
  GOAL_PICKUP,
  GoalController,
} from '../../src/ai/rule'
import { centerCell, stepStatus } from '../../src/ai/rule/core/grid'
import { turnWillCommit } from '../../src/utils/turn-gate'

function arena(): StageData {
  const tiles: string[] = []
  for (let r = 0; r < GRID; r++) tiles.push('.'.repeat(GRID))
  return { id: 9942, name: 'g24 fixes arena', tiles, enemies: ['basic'] }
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
  const p = world.player!
  p.spawnTimer = 0
  p.shieldTimer = 0
  return world
}

function moveOneTick(controller: GoalController, world: World): string | null {
  const sim = new Simulation(world, controller)
  sim.tick()
  controller.endFrame()
  return controller.getMoveDirection()
}

describe('g24 replay fixes', () => {
  it('问题1：炮口按 2×2 足迹 + 6px 弹丸体积覆盖（中心格不在线、左边缘压线也算）', () => {
    const w = makeWorld()
    const enemy = placeEnemy(w, 10, 4, 'basic', 'down')
    const p = w.player!
    // 炮口弹带 x=173..179；车体 x=177..209 压住 2px，但中心格 col12 不在弹带格 (col10/11)。
    p.x = 177
    p.y = 160
    expect(enemyLaneCovers(w, enemy, centerCell(p))).toBe(false)
    expect(enemyLaneCoversBox(w, enemy, p.x, p.y, p.w, p.h)).toBe(true)
    expect(laneCoverCountOnBox(w, p.x, p.y, p.w, p.h)).toBe(1)
  })

  it('问题2：已有在飞弹会击中落点 ⇒ 禁止移动；原地也中弹时放行', () => {
    const w = makeWorld()
    positionPlayer(w, 6, 10, 'up')
    const p = w.player!
    p.speed = 1.6
    // 在飞弹沿 row≈9（y=148..154）向左飞：原地 y=160..192 安全；向上一步 y 下降会撞上。
    w.bullets.push(makeBullet({ x: 176, y: 148, dir: 'left', speed: 4, alive: true }))
    expect(existingBulletWouldHitStay(w, p)).toBe(false)
    expect(existingBulletWouldHitStep(w, p, 'up')).toBe(true)

    const ctl = new GoalController(w, { threatStep: false, safeEntry: false, dodge: false })
    ctl.setGoals([{ type: GOAL_NAVIGATE, targetKind: 1, slot: 0, cell: 6 + 25 * 5 }])
    expect(moveOneTick(ctl, w)).toBeNull()

    // 预留通道：弹道直接覆盖站在原地（原地也会中弹）⇒ 不能因为规则 2 停在原地等死。
    const w2 = makeWorld()
    positionPlayer(w2, 6, 10, 'up')
    const p2 = w2.player!
    p2.speed = 1.6
    w2.bullets.push(makeBullet({ x: 176, y: 160, dir: 'left', speed: 4, alive: true }))
    expect(existingBulletWouldHitStay(w2, p2)).toBe(true)
    const ctl2 = new GoalController(w2, { threatStep: false, safeEntry: false, dodge: false })
    ctl2.setGoals([{ type: GOAL_NAVIGATE, targetKind: 1, slot: 0, cell: 6 + 25 * 5 }])
    expect(moveOneTick(ctl2, w2)).not.toBeNull()
  })

  it('问题2例外：本拍落点用于帮基地挡弹道时不受已有炮弹禁止门拦截', () => {
    const w = makeWorld()
    positionPlayer(w, 10, 20, 'up')
    const p = w.player!
    p.speed = 1.6
    placeEnemy(w, 12, 17, 'basic', 'down')
    // 敌车 col12 朝下直射基地，弹带 x=205..211；玩家 (10,20)→右一步 (11,20) 正好封住裸奔弹道，
    // 且该在飞弹会击中右移路径，但原地 (x=160..192) 不被击中 ⇒ 例外应放行右移。
    w.bullets.push(makeBullet({ x: 205, y: 300, dir: 'down', speed: 4, alive: true }))
    expect(existingBulletWouldHitStay(w, p)).toBe(false)
    expect(existingBulletWouldHitStep(w, p, 'right')).toBe(true)
    const ctl = new GoalController(w, { threatStep: false, safeEntry: false, dodge: false })
    ctl.setGoals([{ type: GOAL_NAVIGATE, targetKind: 1, slot: 0, cell: 13 + 25 * 20 }])
    expect(moveOneTick(ctl, w)).toBe('right')
  })

  it('问题3：北退且前方 ≥4 格空的非基地列 DEFEND 目标暂时移除，star 优先进 PICKUP(priority=1)', () => {
    const w = makeWorld()
    positionPlayer(w, 13, 16, 'up')
    const enemy = placeEnemy(w, 10, 19, 'armor', 'up')
    expect(isDefendThreat(w, enemy)).toBe(true)
    expect(isRetreatingHarmlessDefendTarget(w, enemy)).toBe(true)
    expect(defendThreats(w).some((t) => t.id === enemy.id)).toBe(false)
    w.powerUps.push(makePowerUp(16, 16, 'star'))
    const goals = inferGoals(w, {
      pickupRadius: 2,
      pickupWide: 4,
      pickupDetour: 1,
      ringDanger: -1,
    })
    expect(goals.some((g) => g.type === GOAL_DEFEND)).toBe(false)
    const pickup = goals.find((g) => g.type === GOAL_PICKUP)
    expect(pickup).toBeDefined()
    expect(pickup!.priority).toBe(1)
  })

  it('问题4：开火不慢于玩家的单敌车 ⇒ 对枪优势（不残血缩回）；开火更快则无优势', () => {
    const w = makeWorld()
    positionPlayer(w, 5, 10, 'up')
    const p = w.player!
    p.hp = 50
    const armor = placeEnemy(w, 5, 6, 'armor', 'down')
    expect(soloDuelAdvantage(w, p, armor)).toBe(true)
    const goals = inferGoals(w, { lowHpRetreat: 75, pickupRadius: 0, ringDanger: -1 })
    expect(goals.some((g) => g.type === GOAL_HUNT)).toBe(true)
    expect(goals.some((g) => g.type === GOAL_NAVIGATE)).toBe(false)

    // 口径 2026-12-28：判据是开火频率不是 kind —— 「power」改为把间隔调到比玩家快。
    armor.fireCooldown = p.fireCooldown - 100
    expect(soloDuelAdvantage(w, p, armor)).toBe(false)
    const goalsFast = inferGoals(w, { lowHpRetreat: 75, pickupRadius: 0, ringDanger: -1 })
    expect(goalsFast.some((g) => g.type === GOAL_NAVIGATE)).toBe(true)
  })

  it('问题5：同一列 ≥2 个炮口覆盖 ⇒ 横向脱离到覆盖数更低的相邻格', () => {
    const w = makeWorld()
    positionPlayer(w, 8, 14, 'up')
    const p = w.player!
    placeEnemy(w, 8, 4, 'basic', 'down')
    placeEnemy(w, 9, 5, 'basic', 'down')
    expect(laneCoverCountOnBox(w, p.x, p.y, p.w, p.h)).toBe(2)
    const canStep = (d: 'up' | 'down' | 'left' | 'right'): boolean =>
      stepStatus(w, p, d) === 'free' && turnWillCommit(w, p, d)
    const dir = multiLaneEscapeDir(w, p, canStep)
    expect(dir === 'left' || dir === 'right').toBe(true)
    const vx = dir === 'left' ? -1 : 1
    const after = laneCoverCountOnBox(w, p.x + vx * CELL, p.y, p.w, p.h)
    expect(after).toBeLessThan(2)
  })
})
