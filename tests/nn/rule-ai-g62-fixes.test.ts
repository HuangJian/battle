/**
 * g62-t2000-rule-takeoff.replay 问题的确定性回归用例（2026-12-19）：
 *   A 0:09 近距在飞弹：先算横向切出是否来得及；来不及则计划「转向开火对消」；
 *   B 0:29 边角互卡死锁：两车 AABB 相交且没有可分离步 ⇒ 打死挡路车，别一直空推；
 *   B 0:15 护盾期 SHOOT 空站：有盾、当前火线无人 ⇒ 不新起/不续站桩狙击（去 HUNT）。
 */
import { describe, expect, it } from 'bun:test'
import { GRID, TICK_MS } from '../../src/constants'
import type { StageData } from '../../src/types'
import { World } from '../../src/game/World'
import { Simulation } from '../../src/game/Simulation'
import { clearArena, makeBullet, placeEnemy, positionPlayer, seedWorld } from '../helpers'
import { planPlayerBulletIntercept } from '../../src/ai/rule/core/bullet-intercept'
import { inferGoals } from '../../src/ai/rule/auto-goal'
import { GOAL_HUNT, GOAL_SHOOT, GoalController } from '../../src/ai/rule'
import { GOAL_NAVIGATE } from '../../src/ai/rule/types'

function arena(): StageData {
  const tiles: string[] = []
  for (let r = 0; r < GRID; r++) tiles.push('.'.repeat(GRID))
  return { id: 9962, name: 'g62 fixes arena', tiles, enemies: ['basic'] }
}

function makeWorld(): World {
  const world = seedWorld(62)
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

describe('g62 replay fixes', () => {
  it('问题A：近距在飞弹横向切出来得及 ⇒ 不触发对消计划（交给 evade）', () => {
    const w = makeWorld()
    positionPlayer(w, 10, 10, 'up')
    const p = w.player!
    p.speed = 1.6
    // 水平弹从左侧飞来，与车体同横带；距离 ~19 拍，向下/上挪出命中框 ~12 拍 ⇒ 来得及。
    w.bullets.push(makeBullet({ x: 80, y: 173, dir: 'right', speed: 4, alive: true }))
    expect(planPlayerBulletIntercept(w, p)).toBeNull()
  })

  it('问题A：转向冷却锁死横向脱离 ⇒ 给出「朝来袭弹反向开火对消」计划', () => {
    const w = makeWorld()
    positionPlayer(w, 10, 10, 'right')
    const p = w.player!
    p.speed = 1.6
    p.bulletSpeed = 4
    // 转向冷却未过：up/down 都不可提交 ⇒ 横向切不出来。
    p.prevMoveDir = 'right'
    p.lastTurnMs = w.frame * TICK_MS
    w.bullets.push(makeBullet({ x: 80, y: 173, dir: 'right', speed: 4, alive: true }))
    const plan = planPlayerBulletIntercept(w, p)
    expect(plan).not.toBeNull()
    expect(plan!.escape).toBe(false)
    expect(plan!.faceDir).toBe('left')
    expect(plan!.fireTick).toBeGreaterThan(0)
    expect(plan!.fireTick).toBeLessThan(plan!.hitTick)
  })

  it('问题B2：两车 AABB 相交且无可分离步 ⇒ 开火打死挡路车（不再原地空推）', () => {
    const w = makeWorld()
    positionPlayer(w, 10, 10, 'up')
    const p = w.player!
    p.lastFire = -9999
    p.prevMoveDir = 'up'
    const enemy = placeEnemy(w, 10, 8, 'basic', 'down')
    // 制造 12px 重叠（引擎拒绝任何仍相交的移动 ⇒ 只能打死它脱身）。
    enemy.x = p.x
    enemy.y = p.y - 20
    const ctl = new GoalController(w, { dodge: false, threatStep: false, safeEntry: false })
    ctl.setGoals([{ type: GOAL_NAVIGATE, targetKind: 1, slot: 0, cell: 10 + 25 * 14 }])
    const sim = new Simulation(w, ctl)
    let firedOrKilled = false
    for (let k = 0; k < 60; k++) {
      sim.tick()
      ctl.endFrame()
      for (const ev of w.consumeEvents()) {
        if (ev.type === 'tank_destroyed' && ev.tank.id === enemy.id) firedOrKilled = true
      }
      if (firedOrKilled) break
    }
    expect(firedOrKilled || enemy.hp < enemy.maxHp).toBe(true)
  })

  it('问题B2(录像真因)：下一步被己方守卫占住 ⇒ 不顶上去、不朝它开火，先绕开', () => {
    const w = makeWorld()
    positionPlayer(w, 10, 10, 'up')
    const p = w.player!
    p.lastFire = -9999
    p.prevMoveDir = 'up'
    // 己方守卫（天降神兵）在正上方 7px：引擎 tankHitsTank 会拦玩家，而旧口径只把 enemy 当挡路车。
    const ally = w.createTank('armor', p.x, p.y - 32 - 7, 'down')
    ally.allegiance = 'ally'
    ally.spawnTimer = 0
    ;(w.tanks as typeof w.tanks).push(ally)
    const ctl = new GoalController(w, { dodge: false, threatStep: false, safeEntry: false })
    ctl.setGoals([{ type: GOAL_NAVIGATE, targetKind: 1, slot: 0, cell: 10 + 25 * 4 }])
    const sim = new Simulation(w, ctl)
    let sawUp = false
    let overlapped = false
    for (let k = 0; k < 12; k++) {
      sim.tick()
      ctl.endFrame()
      if (ctl.getMoveDirection() === 'up') sawUp = true
      const ox = p.x < ally.x + ally.w && p.x + p.w > ally.x
      const oy = p.y < ally.y + ally.h && p.y + p.h > ally.y
      if (ox && oy) overlapped = true
      ally.x = p.x // 守卫跟住同一列，持续挡在正上方
      ally.y = p.y - 32 - 7
      ally.vx = 0
      ally.vy = 0
    }
    expect(sawUp).toBe(false)
    expect(overlapped).toBe(false)
  })

  it('回放 desync：守卫键必须在同一拍刷新（否则录制帧把守卫提前一拍触发）', () => {
    const w = makeWorld()
    positionPlayer(w, 2, 10, 'up')
    const p = w.player!
    p.lastFire = -9999
    w.guardStock = 1
    // 敌方在基地另一侧（右）底行直射基地；玩家在左侧且离守位 >8 格 ⇒ 本拍应按下守卫。
    placeEnemy(w, 22, 24, 'basic', 'left')
    const ctl = new GoalController(w, { dodge: false })
    ctl.setGoals([{ type: GOAL_NAVIGATE, targetKind: 1, slot: 0, cell: 2 + 25 * 4 }])
    const sim = new Simulation(w, ctl)
    sim.tick()
    // 修复前：wasItemPressed 读的是上一拍 refresh 的旧值（false）⇒ 本拍不按守卫，录制却记 true。
    expect(ctl.wasItemPressed('guard')).toBe(true)
    expect(w.allies.some((a) => a.alive)).toBe(true)
    ctl.endFrame()
  })

  it('零进展自救：贴边仍请求朝边界方向 ⇒ 清方向重规划，连续 3 次无进展弹槽', () => {
    const w = makeWorld()
    positionPlayer(w, 10, 24, 'down') // y=384 地图底边
    const p = w.player!
    const ctl = new GoalController(w, {})
    ctl.setGoals([
      { type: GOAL_NAVIGATE, targetKind: 1, slot: 0, cell: 10 + 25 * 4 },
      { type: GOAL_NAVIGATE, targetKind: 1, slot: 0, cell: 8 + 25 * 4 },
    ])
    for (let i = 0; i < 3; i++) {
      ctl.committedMoveDir = 'down'
      ctl.motionStall = 30
      ctl.applyZeroProgressEscape(p)
      if (i < 2) expect(ctl.moveDir).toBeNull()
    }
    // 3 次仍零进展 ⇒ 判当前目标不可达并弹槽到下一个目标。
    expect(ctl.activeIndex).toBe(1)
    expect(ctl.stats.unreachable).toBe(1)

    // 方向可走（地图中间朝下）⇒ 不触发。
    const w2 = makeWorld()
    positionPlayer(w2, 10, 10, 'down')
    const ctl2 = new GoalController(w2, {})
    ctl2.setGoals([{ type: GOAL_NAVIGATE, targetKind: 1, slot: 0, cell: 10 + 25 * 20 }])
    ctl2.committedMoveDir = 'down'
    ctl2.motionStall = 30
    ctl2.applyZeroProgressEscape(w2.player!)
    expect(ctl2.moveDir).toBe('down')
    expect(ctl2.stats.unreachable).toBe(0)
  })

  it('问题B1：护盾期 + 当前火线无人 ⇒ 不站桩 SHOOT（无盾时同场景会站）', () => {
    const opts = {
      pickupRadius: 8,
      pickupFirstRadius: 6,
      pickupWide: 16,
      pickupDetour: 6,
      shoot: true,
      shootMode: 'enemy' as const,
      shootHold: false,
      shootWithHunt: true,
      shootMaxHitTicks: 12,
      shootEndgameOff: 4,
      shootPressureMax: 0,
      shootPressureBand: 40,
      shootStand: true,
      shootHorizon: 120,
      shootExpectMin: 0.9,
      shootHoldMin: 0.5,
      shootHoldHorizon: 240,
      shootCooldown: 120,
      shootStandMaxBase: 40,
      shootQuietBase: 12,
      shootDuel: false,
      shootReentry: true,
      shootEntryNoLine: false,
      shootEntryPick: true,
      shootEntryHorizon: 240,
      shootEntryMinHp: 0,
      shootPostDefMinHp: 50,
      shootEntryMaxRow: 23,
      shootExitPreBase: 20,
      shootEntryWalk: 1,
      shootPickMinScore: 0.2,
      shootPickStepW: 2.5,
      shootPickNorthW: 1.0,
      shootPickNowW: 2.0,
      shootPickLaneW: 0.8,
      shootPickFutureW: 1,
      opening: false,
      openingWindow: 900,
      defendLos: true,
      stick: 0,
      nearBaseDist: 16,
      closeRadius: 5,
      closeBaseSlack: 0,
      closeBonus: 6,
      lowHpRetreat: 75,
      defendDist: 8,
      ringDanger: 2,
      multiHunt: 2,
      multiHuntBand: 6,
      baseShooterFirst: true,
      defendCover: false,
      takeover: true,
    }
    const prev = [
      { type: GOAL_NAVIGATE, targetKind: 1, slot: 0, cell: 6 + 25 * 16, stanceHop: true },
    ]
    const plain = makeWorld()
    positionPlayer(plain, 6, 16, 'up')
    placeEnemy(plain, 4, 4, 'basic', 'down')
    const gPlain = inferGoals(plain, { ...opts, prev })
    expect(gPlain.some((g) => g.type === GOAL_SHOOT)).toBe(true)

    const shielded = makeWorld()
    positionPlayer(shielded, 6, 16, 'up')
    shielded.player!.shieldTimer = 2000
    placeEnemy(shielded, 4, 4, 'basic', 'down')
    const gShielded = inferGoals(shielded, { ...opts, prev })
    expect(gShielded.some((g) => g.type === GOAL_SHOOT)).toBe(false)
    expect(gShielded.some((g) => g.type === GOAL_HUNT)).toBe(true)
  })
})
