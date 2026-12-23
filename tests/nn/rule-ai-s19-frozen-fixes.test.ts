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
