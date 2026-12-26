/**
 * hard-s28-base-l3-t16-seed43895748.replay（stage 27 Thicket / seed 43895748 / 满池 id=1007）：
 *   问题1（tick 897 前后）：底行敌车 #7（刚在 t887 开火、下一发冷却还剩 ~43 拍）的上一发横弹已越过
 *     我方南向弹带拦截线，玩家仍被 `southLaneShotWait` 返回 0 强制 `firing=true` 盲射封锁，把满膛子弹
 *     打在空地（弹带窗口仅 ~3 拍，而敌车冷却还差 ~43 拍不可能出弹），结果 #7（40 HP）随后横穿弹带时
 *     玩家枪在冷却且转向西去，放任 #7 拆家。
 *   问题2（tick 914 前后）：玩家在 defend 底行封路途中被西向锁存/侧移与规避拉离 #7 与基地之间的走廊。
 */
import { describe, expect, it } from 'bun:test'
import { BASE_POS, CELL, GRID, type Direction } from '../../src/constants'
import type { World } from '../../src/game/World'
import { clearArena, makeBullet, placeEnemy, positionPlayer, seedWorld } from '../helpers'
import { GOAL_HUNT, GOAL_NAVIGATE, GoalController } from '../../src/ai/rule'
import { southLaneShotWait } from '../../src/ai/rule/goals/south-lane'
import { bottomRowLaneThreat } from '../../src/ai/rule/goals/defend-threat'
import { bottomRowInterceptCell } from '../../src/ai/rule/goals/goal-defend'
import { laneAhead } from '../../src/ai/rule/core/seal'
import { bulletBaseImpactTicks } from '../../src/ai/rule/core/base-intercept'
import { evadeProposal } from '../../src/ai/rule/survival/evade'
import { type MoveProposal, type SurvivalContext } from '../../src/ai/rule/survival/proposal'
import { TURN_HOLD_TICKS } from '../../src/ai/rule/contracts/tuning'
import { predictHitTick } from '../../src/ai/rule/core/shot-model'

const TILES: string[] = []
for (let r = 0; r < GRID; r++) TILES.push('.'.repeat(GRID))

function makeWorld(baseHp = 120): World {
  const w = seedWorld(43895748)
  w.state = 'playing'
  w.loadStageData({ id: 9951, name: 's28-t16 arena', tiles: TILES, enemies: ['basic'] } as never, 0)
  clearArena(w)
  w.spawnQueue = []
  w.tanks = []
  w.baseMaxHp = 120
  w.baseHp = baseHp
  w.enemiesTotal = 20
  w.enemiesRemaining = 20
  w.frame = 100
  w.rules = { ...w.rules, turnCooldownMs: 200, fireModel: 'cooldown' }
  const p = w.player!
  p.spawnTimer = 0
  p.shieldTimer = 0
  p.speed = 1.0
  p.bulletSpeed = 4.2
  p.damage = 105
  p.nextFireInterval = 830
  p.lastFire = -1_000_000 // 玩家枪膛满就绪 ⇒ 若返回 0 强压枪必然真打出
  p.lastTurnMs = -1_000_000
  return w
}

describe('s28-t16 ① 封锁直击位不盲射：敌冷却未好或上一发已越过拦截线时不强置 firing', () => {
  it('无在飞来袭弹且目标底行敌车刚开火（cooldown 未好）⇒ 不强制盲射封锁', () => {
    const w = makeWorld(70)
    positionPlayer(w, 6, 21, 'down')
    const p = w.player!
    p.dir = 'down'
    p.prevMoveDir = 'down'
    const e = placeEnemy(w, 2, 24, 'basic', 'right')
    e.x = 39
    e.y = 384
    e.lastFire = w.frame * (1000 / 60) // 本拍刚开火 ⇒ 冷却还差 ~50 拍
    e.nextFireInterval = 850
    w.tileMap.grid[23]![12] = 'brick'
    w.tileMap.rebuildBaseCache()
    expect(bottomRowLaneThreat(w.tileMap, e, w.frame)).toBe(true)
    expect(w.bullets.length).toBe(0)

    expect(southLaneShotWait(w, p)).toBe(-1)
    // 控制器集成层：也不得强置 firing=true（枪膛保持满，留给击伤敌人/真实拦截）
    const ctl = new GoalController(w, { replanEvery: 30 })
    ctl.setGoals([
      { type: GOAL_HUNT, targetKind: 2, slot: 0, cell: 2 + 25 * 24, trackId: e.id, defend: true },
    ])
    ctl.getMoveDirection()
    expect(ctl.isFiring()).toBe(false)
  })

  it('上一发来袭横弹已越过我方拦截列（仍在飞向基地但无法再对消）⇒ 不盲射封锁', () => {
    const w = makeWorld(70)
    positionPlayer(w, 6, 21, 'down')
    const p = w.player!
    p.dir = 'down'
    p.prevMoveDir = 'down'
    const e = placeEnemy(w, 3, 24, 'basic', 'right')
    e.x = 56
    e.y = 384
    e.lastFire = w.frame * (1000 / 60)
    e.nextFireInterval = 850
    w.tileMap.grid[23]![12] = 'brick'
    w.tileMap.rebuildBaseCache()
    // 我方南向弹带在 x≈109..115；敌弹已飞到 x=140（越过拦截线），继续向右飞向基地 col12（x=192）
    const b = makeBullet({ x: 140, y: 397, dir: 'right', speed: 4.0, ownerKind: 'basic' })
    b.allegiance = 'enemy'
    b.isPlayer = false
    w.bullets.push(b)

    // 夹具自证：这发弹仍是能打到基地的横弹，只是我方当前列追不上对消
    expect(bulletBaseImpactTicks(w, b)).toBeGreaterThan(0)
    expect(southLaneShotWait(w, p)).toBe(-1)

    const ctl = new GoalController(w, { replanEvery: 30 })
    ctl.setGoals([
      { type: GOAL_HUNT, targetKind: 2, slot: 0, cell: 3 + 25 * 24, trackId: e.id, defend: true },
    ])
    ctl.getMoveDirection()
    expect(ctl.isFiring()).toBe(false)
  })

  it('正例：存在真实可截击的来袭弹 ⇒ 保留择机等待（bestWait > 0）与到拍开火', () => {
    const w = makeWorld(120)
    for (const c of [12, 13, 14]) w.tileMap.grid[23]![c] = 'brick'
    w.tileMap.grid[24]![14] = 'brick'
    w.tileMap.grid[25]![14] = 'brick'
    w.tileMap.rebuildBaseCache()
    positionPlayer(w, 10, 20, 'down')
    const p = w.player!
    p.dir = 'down'
    p.prevMoveDir = 'down'
    p.bulletSpeed = 4.4666667
    placeEnemy(w, 4, 24, 'basic', 'right')
    // g17 既有可对消弹几何（与我方列 x≈173 前方交会）
    const shot = makeBullet({ x: 120, y: 397, dir: 'right', speed: 3.7, ownerKind: 'basic' })
    w.bullets.push(shot)

    const w0 = southLaneShotWait(w, p)
    expect(w0).toBeGreaterThan(0)

    const ctl = new GoalController(w, { replanEvery: 30 })
    ctl.setGoals([{ type: GOAL_NAVIGATE, targetKind: 1, cell: 10 + 25 * 24 }])
    let firedAt = -1
    for (let k = 0; k < 20; k++) {
      w.frame = k
      ctl.endFrame()
      expect(ctl.getMoveDirection()).toBe('down')
      if (ctl.isFiring()) {
        firedAt = k
        break
      }
      shot.x += shot.speed
    }
    expect(firedAt).toBe(w0)
    expect(BASE_POS.col).toBeGreaterThan(6)
  })
})

function makeEvadeConfig(): SurvivalContext['config'] {
  return {
    baseIntercept: false,
    baseSeal: false,
    baseSealCells: 6,
    baseSealRing: 0,
    baseSealNear: 0,
    baseSealMaxRun: 0,
    huntEvade: true,
    huntEvadeClearance: 32,
    huntEvadeMinTicks: 8,
    huntEvadeMuzzle: true,
    huntEvadeMuzzleReady: 6,
    huntEvadeMuzzleCd: 45,
    huntEvadeMuzzleMode: 'any',
    huntEvadeMuzzleMinDist: 0,
    huntEvadeMuzzleCells: 20,
    huntEvadeMuzzleHold: 4,
    huntIceCommit: true,
    dodge: false,
    baseFlatFace: 0,
  } as SurvivalContext['config']
}

function makeEvadeCtx(over: Partial<SurvivalContext> = {}): SurvivalContext {
  return {
    firing: false,
    opfireFired: false,
    turnFireDir: null,
    carveCell: null,
    goalCell: { col: 6, row: 24 },
    stanceCell: null,
    goalType: GOAL_HUNT,
    goalTargetKind: 2,
    standingAtGoal: false,
    baseFallbackActive: false,
    fenceActive: false,
    defendPeriod: false,
    config: makeEvadeConfig(),
    state: {
      heldDir: null,
      heldTicks: 0,
      muzzleEvadeAt: -1,
      muzzleEvadeDir: null,
      muzzleEvadeUntil: -1,
      muzzleSafeUntil: -1,
      muzzlePowerHold: false,
      iceCommitDir: null,
      iceCommitUntil: -1,
    } as SurvivalContext['state'],
    ...over,
  }
}

function runEvadeProposal(w: World, baseDir: Direction | null, ctx: SurvivalContext): MoveProposal {
  const out: MoveProposal = {
    source: 'evade',
    triggered: false,
    dir: null,
    priority: 20,
    gate: 'force',
    holdTicks: TURN_HOLD_TICKS,
    replan: false,
    cancelFire: false,
  }
  evadeProposal(out, w, w.player!, { dir: baseDir, moveSrc: 'drive' }, ctx)
  return out
}

function addEnemyBullet(
  w: World,
  x: number,
  y: number,
  dir: Direction,
  speed = 4.0,
  damage = 100,
): ReturnType<typeof makeBullet> {
  const b = makeBullet({ x, y, dir, speed, ownerKind: 'basic' })
  b.allegiance = 'enemy'
  b.isPlayer = false
  b.damage = damage
  w.bullets.push(b)
  return b
}

describe('s28-t16 ②a 一炮可杀移动底行横车：守正南/迎击列，不绕玩家后方尾随列', () => {
  function setupLane(
    threatHp: number,
    mirror = false,
  ): { w: World; p: NonNullable<World['player']>; e: ReturnType<typeof placeEnemy> } {
    const w = makeWorld(70)
    const p = w.player!
    p.x = mirror ? 20 * CELL : 96
    p.y = 330.1
    p.dir = 'down'
    p.prevMoveDir = 'down'
    p.speed = 1.0
    const e = placeEnemy(w, mirror ? 22 : 3, 24, 'basic', mirror ? 'left' : 'right')
    e.x = mirror ? 356 : 55.9
    e.y = 384
    e.vx = mirror ? -1.02 : 1.02
    e.vy = 0
    e.moving = true
    e.hp = threatHp
    e.lastFire = w.frame * (1000 / 60)
    return { w, p, e }
  }

  it('向右逼近的 40 HP（一炮可杀）底行横车 ⇒ 选格不西退玩家后方，落正南同列 col=6', () => {
    const { w, p, e } = setupLane(40)
    expect(bottomRowLaneThreat(w.tileMap, e, w.frame)).toBe(true)
    expect(p.damage).toBeGreaterThanOrEqual(e.hp)
    const pcol = Math.floor(p.x / CELL)
    expect(pcol).toBe(6)
    const cell = bottomRowInterceptCell(w, p, e, 24, true)
    expect(cell).not.toBeNull()
    expect(cell!.row).toBe(24)
    expect(cell!.col).toBeGreaterThanOrEqual(pcol)
    expect(cell!.col).toBe(6)
  })

  it('正例（厚血非一炮可杀）：350 HP armor 保持旧「敌车先过」尾随列口径（选 col < pcol）', () => {
    const { w, p, e } = setupLane(350)
    expect(p.damage).toBeLessThan(e.hp)
    const cell = bottomRowInterceptCell(w, p, e, 24, true)
    expect(cell).not.toBeNull()
    expect(cell!.row).toBe(24)
    expect(cell!.col).toBeLessThan(Math.floor(p.x / CELL))
  })

  it('向左逼近（基地右侧）的一炮可杀底行横车 ⇒ 对称不东退玩家后方，落正南同列', () => {
    const { w, p, e } = setupLane(40, true)
    expect(bottomRowLaneThreat(w.tileMap, e, w.frame)).toBe(true)
    expect(p.damage).toBeGreaterThanOrEqual(e.hp)
    const pcol = Math.floor(p.x / CELL)
    const cell = bottomRowInterceptCell(w, p, e, 24, true)
    expect(cell).not.toBeNull()
    expect(cell!.row).toBe(24)
    expect(cell!.col).toBeLessThanOrEqual(pcol)
    expect(cell!.col).toBe(pcol)
  })
})

describe('s28-t16 ②b DEFEND 非致命守位：当前站位能一炮击杀直击敌车时，不被非致命在飞弹闪开', () => {
  function setupKillHold(): {
    w: World
    e: ReturnType<typeof placeEnemy>
    b: ReturnType<typeof addEnemyBullet>
  } {
    const w = makeWorld(70)
    const p = w.player!
    p.x = 96
    p.y = 351.2
    p.dir = 'down'
    p.prevMoveDir = 'down'
    p.hp = 263
    p.damage = 105
    p.bulletSpeed = 4.33
    p.lastTurnMs = -1_000_000
    const e = placeEnemy(w, 6, 24, 'basic', 'right')
    e.x = 102
    e.y = 384
    e.vx = 1.02
    e.vy = 0
    e.moving = true
    e.hp = 40
    // 北侧远车（如 #118）射来的纵向实弹：x=106..112 对准玩家车体 x=96..122，37 拍左右撞车，单发 100
    const b = addEnemyBullet(w, 106, 200, 'down', 4.1, 100)
    return { w, e, b }
  }

  it('DEFEND + 当前朝向 predictHit 有解且一炮可杀直击敌车 + 来袭单发 100 < hp263 ⇒ 不触发闪避', () => {
    const { w, e } = setupKillHold()
    const p = w.player!
    // 夹具自证：直击基地判定成立、当前朝向射击几何解存在
    expect(laneAhead(w, e) === 'base').toBe(true)
    expect(predictHitTick(w, p, p.bulletSpeed, e, 'down', false)).toBeGreaterThanOrEqual(0)
    const ctx = makeEvadeCtx({ defendPeriod: true })
    const out = runEvadeProposal(w, null, ctx)
    expect(out.triggered).toBe(false)
  })

  it('正例（一击毙命仍闪）：玩家 hp=90 < 来袭单发伤害 100 ⇒ 照常触发横向闪避（同时自证弹确实威胁站位）', () => {
    const { w } = setupKillHold()
    w.player!.hp = 90
    const out = runEvadeProposal(w, null, makeEvadeCtx({ defendPeriod: true }))
    expect(out.triggered).toBe(true)
    expect(out.dir !== null).toBe(true)
  })

  it('正例（非 DEFEND 仍闪）：defendPeriod=false ⇒ 照常触发闪避', () => {
    const { w } = setupKillHold()
    const out = runEvadeProposal(w, null, makeEvadeCtx({ defendPeriod: false }))
    expect(out.triggered).toBe(true)
  })

  it('正例（一炮打不死则不值得挨弹：敌 hp=250 > 玩家弹伤 105）⇒ 照常触发闪避', () => {
    const { w, e } = setupKillHold()
    e.hp = 250
    const out = runEvadeProposal(w, null, makeEvadeCtx({ defendPeriod: true }))
    expect(out.triggered).toBe(true)
  })
})
