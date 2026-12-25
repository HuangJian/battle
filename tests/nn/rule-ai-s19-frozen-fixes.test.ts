/**
 * hard-s19 Frozen Field 命尽局修复（2026-12-23 用户口径）：
 * 共同的站位缺陷 = `StanceSelector.trySticky` 的粘滞位安全门只看 arrive+12 拍。
 * 玩家刚开过火、冷却还剩几十拍时，敌车下一发（或中央开放长廊的第三方补枪）
 * 在冷却期内落到粘滞格也判安全 ⇒ 站在炮口线上等枪、近距对枪白吃伤害。
 *
 * 修法：玩家装填期内扩展粘滞位弹道安全门到 arrive+min(reloadTicks,20) 拍；
 * 20 拍封顶避免过早放弃守家/封路粘滞位（未封顶版满池 baseDead 翻转）。
 * 诊断依据：70/73 可归因受击在敌开火后 ≤30 拍、中位 6 拍命中。
 */
import { describe, expect, it } from 'bun:test'
import { CELL, TICK_MS, type Direction } from '../../src/constants'
import type { StageData } from '../../src/types'
import type { World } from '../../src/game/World'
import { clearArena, makeBullet, placeEnemy, positionPlayer, seedWorld } from '../helpers'
import {
  StanceSelector,
  type StanceOptions,
  type StanceSelectorDeps,
} from '../../src/ai/rule/exec/stance-selector'
import { emptyStats, GOAL_HUNT } from '../../src/ai/rule/types'
import { stanceCellUnsafe } from '../../src/ai/rule/predict/safe-entry'

function arena(): StageData {
  const tiles: string[] = []
  for (let r = 0; r < 26; r++) tiles.push('.'.repeat(26))
  return { id: 9959, name: 's19 frozen fixes arena', tiles, enemies: ['basic'] }
}

function makeWorld(): World {
  const world = seedWorld(19)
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
  const p = world.player!
  p.spawnTimer = 0
  p.shieldTimer = 0
  p.speed = 1.7
  p.nextFireInterval = 1200
  p.lastFire = -999_999
  p.lastTurnMs = -1_000_000
  return world
}

const OPTS: StanceOptions = {
  huntSafeStance: false,
  endgameFlank: false,
  safeEntry: true,
  defendStanceWalk: 12,
  huntNearStance: false,
  huntFaceWeight: 100,
  huntStanceMax: 0,
  huntStanceDist: 1,
  huntStanceLock: false,
  huntMultiCover: false,
  huntMultiCoverW: 0,
  huntBaseAhead: false,
  huntBaseAheadTicks: 30,
  huntBaseAheadCells: 12,
  huntStanceStick: true,
  huntBaseFallbackMaxGoals: 2,
  baseAlertOn: false,
  baseAlertStance: 8,
  huntWalkCap: 12,
  huntBlockBase: 0,
  huntInterceptWait: 0,
  baseSeal: false,
  baseSealCells: 4,
  baseFlatFace: 0,
  stanceHold: 0,
  stanceHoldRange: 0,
}

function makeSelector(world: World, enemy: ReturnType<typeof placeEnemy>): StanceSelector {
  const deps: StanceSelectorDeps = {
    world,
    opts: OPTS,
    envDefHoldNow: false,
    goals: () => [
      {
        type: GOAL_HUNT,
        targetKind: 2,
        cell: enemy.x / CELL + 25 * (enemy.y / CELL),
        trackId: enemy.id,
      },
    ],
    goalIdx: () => 0,
    goalCell: () => ({ col: (enemy.x / CELL) | 0, row: (enemy.y / CELL) | 0 }),
    trackedId: () => enemy.id,
    baseAlertUntil: () => -1,
    fenceActive: () => false,
    shielded: () => false,
    currentGoalDefend: () => false,
    inDefendPeriod: () => false,
    soloHuntActive: () => false,
    stats: emptyStats(),
  }
  return new StanceSelector(deps)
}

/** 在玩家粘滞格上方 `ticks` 拍处放一发朝下的敌弹（speed 4px/拍）。 */
function incomingBullet(world: World, col: number, row: number, ticks: number): void {
  const b = makeBullet({
    x: col * CELL + 8,
    y: row * CELL - ticks * 4,
    dir: 'down' as Direction,
    speed: 4,
  })
  world.bullets.push(b)
}

function stickyFixture() {
  const w = makeWorld()
  const p = w.player!
  positionPlayer(w, 10, 18, 'left')
  const e = placeEnemy(w, 10, 10, 'basic', 'down')
  const sel = makeSelector(w, e)
  // 预置粘滞位：玩家就站在 (10,18)，锁敌 e，朝向分 0（前向）
  sel.state.stanceCell = { col: 10, row: 18 }
  sel.state.stanceFace = 0
  sel.state.stanceEnemyCol = 10
  sel.state.stanceEnemyRow = 10
  sel.state.stanceLockEnemy = e.id
  sel.state.stanceTick = 10
  return { w, p, e, sel }
}

describe('Frozen Field 命尽局：粘滞位装填期弹道安全门', () => {
  it('玩家冷却中 + 敌弹落在 arrive+12..20 拍 ⇒ 旧安全门判安全、新门放弃粘滞位', () => {
    const { w, p, sel } = stickyFixture()
    incomingBullet(w, 10, 18, 15)
    const st = sel.state.stanceCell!
    // 几何前提自证：arrive+12 拍内不会挨打（旧门放过的正是这段），15 拍才命中
    expect(stanceCellUnsafe(w, p, st)).toBe(false)
    // 刚开过火，装填期还剩 ~66 拍 > 12
    p.lastFire = w.frame * TICK_MS - 100
    sel.selectStance(p, w.tanks[w.tanks.length - 1]!)
    expect(sel.state.lastStrategy).not.toBe('sticky')
  })

  it('对照：玩家枪已就绪 ⇒ 保留对枪粘滞位', () => {
    const { w, p, sel } = stickyFixture()
    incomingBullet(w, 10, 18, 15)
    p.lastFire = -999_999
    sel.selectStance(p, w.tanks[w.tanks.length - 1]!)
    expect(sel.state.lastStrategy).toBe('sticky')
  })

  it('对照：敌弹在 20 拍封顶之外才到达 ⇒ 不过早放弃守位粘滞', () => {
    const { w, p, sel } = stickyFixture()
    incomingBullet(w, 10, 18, 30)
    p.lastFire = w.frame * TICK_MS - 100 // 装填期仍长
    expect(stanceCellUnsafe(w, p, sel.state.stanceCell!)).toBe(false)
    sel.selectStance(p, w.tanks[w.tanks.length - 1]!)
    expect(sel.state.lastStrategy).toBe('sticky')
  })
})

describe('Frozen Field 命尽局：低血长距粘滞锁定让位', () => {
  /**
   * 玩家低血（≤1/3 血）、不在守家期、基地满血：旧粘滞位离玩家 >2 格，敌车却贴近该位
   * （dEnemy<=3）⇒ 玩家会隔着半张图走向旧射击位；低血期应放弃该远程锁定、重新选位。
   */
  function remoteStickyFixture(hp: number): {
    w: World
    p: ReturnType<typeof seedWorld>['player'] & object
    sel: StanceSelector
    enemy: ReturnType<typeof placeEnemy>
  } {
    const w = makeWorld()
    const p = w.player!
    w.lives = 3
    p.maxHp = 263
    p.hp = hp
    positionPlayer(w, 10, 22, 'down')
    // 敌车在旧粘滞位 (10,18) 上方 3 格，朝上（炮口不压玩家/站位）；玩家在 4 格外。
    const e = placeEnemy(w, 10, 15, 'basic', 'up')
    const sel = makeSelector(w, e)
    sel.state.stanceCell = { col: 10, row: 18 }
    sel.state.stanceFace = 0
    sel.state.stanceEnemyCol = 10
    sel.state.stanceEnemyRow = 15
    sel.state.stanceLockEnemy = e.id
    sel.state.stanceTick = 10
    return { w, p, sel, enemy: e }
  }

  it('低血 + 玩家远离粘滞位 + 敌车贴近该位（非守家/满基地）⇒ 放弃远程粘滞', () => {
    const { p, sel, enemy } = remoteStickyFixture(63)
    // 几何前提：旧粘滞位与玩家距离 4、与敌车距离 3（旧逻辑 dEnemy<=3 会锁住）
    expect(Math.abs(sel.state.stanceCell!.row - 22)).toBe(4)
    expect(Math.abs(sel.state.stanceCell!.row - 15)).toBe(3)
    const res = sel.selectStance(p, enemy)
    expect(res.cell).not.toBeNull()
    expect(sel.state.lastStrategy).not.toBe('sticky')
  })

  it('对照：满血时相同几何仍保留远程粘滞位', () => {
    const { p, sel, enemy } = remoteStickyFixture(263)
    sel.selectStance(p, enemy)
    expect(sel.state.lastStrategy).toBe('sticky')
  })

  it('对照：基地受损时低血也不放弃粘滞位（守家优先）', () => {
    const { w, p, sel, enemy } = remoteStickyFixture(63)
    w.baseHp = 80
    sel.selectStance(p, enemy)
    expect(sel.state.lastStrategy).toBe('sticky')
  })
})

describe('Frozen Field 命尽局：最后一命对远距 armor 改走背/侧击保守间距', () => {
  function armorSpacingFixture(
    lives: number,
    kind: 'armor' | 'basic' = 'armor',
    enemyRow = 8,
    playerRow = 20,
  ): {
    w: World
    p: ReturnType<typeof seedWorld>['player'] & object
    sel: StanceSelector
    enemy: ReturnType<typeof placeEnemy>
  } {
    const w = makeWorld()
    const p = w.player!
    w.lives = lives
    p.hp = p.maxHp
    positionPlayer(w, 10, playerRow, 'up')
    const e = placeEnemy(w, 10, enemyRow, kind, 'down')
    const sel = makeSelector(w, e)
    return { w, p, sel, enemy: e }
  }

  it('最后一命 + 10 格外 armor ⇒ 选背/侧击位（face>=2），不正面贴近', () => {
    const { p, sel, enemy } = armorSpacingFixture(1)
    const res = sel.selectStance(p, enemy)
    expect(res.cell).not.toBeNull()
    expect(res.face).toBeGreaterThanOrEqual(2)
    expect(sel.state.lastStrategy).toBe('pick-stance')
  })

  it('对照：非最后命（lives=2）相同几何 ⇒ 不启用保守间距（正面位 face<=1）', () => {
    const { p, sel, enemy } = armorSpacingFixture(2)
    const res = sel.selectStance(p, enemy)
    expect(res.cell).not.toBeNull()
    expect(res.face).toBeLessThanOrEqual(1)
  })

  it('对照：非 armor（basic）相同几何 ⇒ 不启用保守间距', () => {
    const { p, sel, enemy } = armorSpacingFixture(1, 'basic')
    const res = sel.selectStance(p, enemy)
    expect(res.cell).not.toBeNull()
    expect(res.face).toBeLessThanOrEqual(1)
  })

  it('对照：armor 但距离 <10 格（row14 对 row20）⇒ 不启用保守间距', () => {
    const { p, sel, enemy } = armorSpacingFixture(1, 'armor', 14, 20)
    const res = sel.selectStance(p, enemy)
    expect(res.cell).not.toBeNull()
    expect(res.face).toBeLessThanOrEqual(1)
  })
})
