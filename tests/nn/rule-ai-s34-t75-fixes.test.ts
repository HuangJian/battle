/**
 * hard-s34-base-l3-t75-seed43895742.replay 问题回归（2026-12-27 用户口径）：
 *   t4334：地图西侧有 southStrikeThreat、地图东侧有 fence，player 却不捡。
 *   口径：有 ≥2 辆敌车在下半区，或 southStrikeThreat ≥1 时，player 应优先拾取
 *   高价值防守道具（freeze / bomb / fence / emp）。
 *
 * 复现根因：DEFEND 期 `safeDefendPickup` 已能选到可达的 fence，但 `defendHighRace`
 * 物理竞速未赢（旧拆家估算只把多层砖墙算 1 发，把 174 拍估成 78 拍）时把
 * DEFEND_VALUE_PICKUPS 目标清成 null，导致完全不出 PICKUP。
 * 2026-12-27 追问口径：紧急局面仍须评估拾取耗时 vs 拆家耗时，能安全拿到才拿。
 */
import { describe, expect, it } from 'bun:test'
import { BASE_POS, GRID } from '../../src/constants'
import type { PowerUp, StageData } from '../../src/types'
import type { World } from '../../src/game/World'
import { DIFFICULTIES } from '../../src/config/difficulty'
import { RULES } from '../../src/config/rules'
import { clearArena, makePowerUp, placeEnemy, positionPlayer, seedWorld } from '../helpers'
import { inferGoals } from '../../src/ai/rule/auto-goal'
import { GOAL_DEFEND, GOAL_PICKUP } from '../../src/ai/rule/types'
import { PANEL_GOAL_OPTIONS } from '../../src/ai/rule/panel'
import {
  DEFEND_VALUE_PICKUPS,
  pickupReachTicks,
  safeDefendPickup,
} from '../../src/ai/rule/goals/goal-pickup'
import { enemyDefendKillTicks } from '../../src/ai/rule/goals/pickup-policy'
import { southStrikeThreat } from '../../src/ai/rule/goals/south-lane'
import { defendThreats } from '../../src/ai/rule/goals/defend-threat'

function arena(): StageData {
  const tiles: string[] = []
  for (let r = 0; r < GRID; r++) tiles.push('.'.repeat(GRID))
  return { id: 9934, name: 's34 t75 fixes arena', tiles, enemies: ['basic'] }
}

function buildRing(w: World): void {
  for (const c of [BASE_POS.col - 1, BASE_POS.col, BASE_POS.col + 1, BASE_POS.col + 2]) {
    w.tileMap.set(c, 23, 'brick')
  }
  for (const r of [24, 25]) {
    w.tileMap.set(BASE_POS.col - 1, r, 'brick')
    w.tileMap.set(BASE_POS.col + 2, r, 'brick')
  }
  w.tileMap.rebuildBaseCache()
}

function makeWorld(seed: number, baseHp = 48): World {
  const w = seedWorld(seed)
  w.state = 'playing'
  w.difficultyKey = 'hard'
  w.difficulty = DIFFICULTIES['hard']!
  w.rules = RULES['hard']!
  w.loadStageData(arena(), 0)
  clearArena(w)
  buildRing(w)
  w.spawnQueue = []
  w.tanks = []
  w.powerUps = []
  w.bullets = []
  w.enemiesSpawned = 0
  w.enemiesTotal = 99
  w.enemiesRemaining = 99
  w.baseMaxHp = 120
  w.baseHp = baseHp
  w.freezeTimer = 0
  const p = w.player!
  p.spawnTimer = 0
  p.shieldTimer = 0
  p.hp = 63
  p.maxHp = 263
  p.speed = 1.1
  p.nextFireInterval = 820
  p.lastFire = -1_000_000
  p.lastTurnMs = -1_000_000
  p.vx = 0
  p.vy = 0
  p.moving = false
  positionPlayer(w, 18, 18, 'up')
  return w
}

/** 中心格 (23,25) 的场外右下方 fence；与录像 t4334 同几何（x=352, y=384）。 */
function placeFence(w: World): PowerUp {
  const pu = makePowerUp(22, 24, 'fence', { id: 729 })
  w.powerUps.push(pu)
  return pu
}

/** 基地正上方偏西的 southStrikeThreat（对应录像 t4334 的 #656）。 */
function placeBaseStrike(w: World): ReturnType<typeof placeEnemy> {
  const e = placeEnemy(w, 12, 17, 'power', 'down')
  e.lastFire = -1_000_000
  return e
}

/** 与录像 Battlement t4334 同几何：ST 炮线到环墙前还有 2 层砖（共 3 层，拆家 ~174 拍）。 */
function addStrikeLaneWalls(w: World): void {
  w.tileMap.set(12, 20, 'brick')
  w.tileMap.set(12, 21, 'brick')
  w.tileMap.rebuildBaseCache()
}

function playStraight(w: World): ReturnType<typeof placeEnemy> {
  const e = placeEnemy(w, 12, 22, 'fast', 'right')
  e.lastFire = -1_000_000
  return e
}

describe('s34-t75：下半区 ≥2 敌车或 southStrikeThreat ≥1 ⇒ 高价值防守道具优先', () => {
  for (const type of [
    'freeze',
    'bomb',
    'fence',
    'emp',
  ] as const satisfies readonly PowerUp['type'][]) {
    it(`southStrikeThreat ≥1 且竞速可赢：应输出 ${type} 的 PICKUP priority=1`, () => {
      const w = makeWorld(43895742)
      placeBaseStrike(w)
      // 北侧非威胁车占位，确保“ST≥1”但下半区只有 1 辆威胁的对照不靠 ≥2 数量。
      const north = placeEnemy(w, 2, 8, 'fast', 'up')
      north.lastFire = -1_000_000
      // 3 层砖 ⇒ 拆家 174 拍 > 拾取 ~146 拍，竞速可赢。
      addStrikeLaneWalls(w)
      w.powerUps.push(makePowerUp(22, 24, type, { id: 730 }))
      const p = w.player!
      expect(southStrikeThreat(w, w.tanks[0]!)).toBe(true)
      const defs = defendThreats(w)
      expect(defs.length).toBeGreaterThan(0)
      expect(pickupReachTicks(w, p, 23, 25)).toBeLessThan(enemyDefendKillTicks(w, defs))
      expect(safeDefendPickup(w, p, 12, 12)?.type).toBe(type)
      const goals = inferGoals(w, PANEL_GOAL_OPTIONS)
      const pk = goals.find((g) => g.type === GOAL_PICKUP)
      expect(pk, `${type} 应输出 PICKUP`).toBeDefined()
      expect(pk!.priority).toBe(1)
      expect(goals[0]!.type).toBe(GOAL_PICKUP)
    })
  }

  it('southStrikeThreat ≥1 但拾取耗时 ≥ 拆家耗时（基地先没）：不抢捡，先守家', () => {
    const w = makeWorld(43895742)
    placeBaseStrike(w)
    const north = placeEnemy(w, 2, 8, 'fast', 'up')
    north.lastFire = -1_000_000
    // 无额外砖层（只有环墙 1 层）：拆家 ~79 拍 < 拾取 ~146 拍，不值得离开守位。
    w.powerUps.push(makePowerUp(22, 24, 'fence', { id: 730 }))
    const p = w.player!
    const defs = defendThreats(w)
    expect(defs.length).toBeGreaterThan(0)
    expect(enemyDefendKillTicks(w, defs)).toBeLessThan(pickupReachTicks(w, p, 23, 25))
    expect(safeDefendPickup(w, p, 12, 12)?.type).toBe('fence')
    const goals = inferGoals(w, PANEL_GOAL_OPTIONS)
    expect(goals.some((g) => g.type === GOAL_DEFEND)).toBe(true)
    expect(goals.some((g) => g.type === GOAL_PICKUP && g.priority === 1)).toBe(false)
    expect(goals[0]!.type).toBe(GOAL_DEFEND)
  })

  it('下半区 ≥2 辆敌车（均非 southStrikeThreat）且竞速可赢：高价值 fence 应 PICKUP priority=1', () => {
    const w = makeWorld(43895743)
    const baseThreat = playStraight(w)
    const southOther = placeEnemy(w, 4, 20, 'armor', 'left')
    southOther.lastFire = -1_000_000
    // 脚边 2 格的 fence：拾取 ~30 拍 < 拆家 ~70 拍，竞速可赢。
    const pu = makePowerUp(18, 20, 'fence', { id: 729 })
    w.powerUps.push(pu)
    const p = w.player!
    // 两辆都在下半区（中心行 ≥13），但没有 southStrikeThreat。
    expect(southStrikeThreat(w, baseThreat)).toBe(false)
    expect(southStrikeThreat(w, southOther)).toBe(false)
    const defs = defendThreats(w)
    expect(defs.length).toBeGreaterThan(0)
    expect(pickupReachTicks(w, p, 19, 21)).toBeLessThan(enemyDefendKillTicks(w, defs))
    expect(safeDefendPickup(w, p, 12, 12)?.type).toBe('fence')
    const goals = inferGoals(w, PANEL_GOAL_OPTIONS)
    const pk = goals.find((g) => g.type === GOAL_PICKUP)
    expect(pk, 'fence 应输出 PICKUP').toBeDefined()
    expect(pk!.priority).toBe(1)
    expect(goals[0]!.type).toBe(GOAL_PICKUP)
  })

  it('负例对照：仅 1 辆下半区敌车且无 southStrikeThreat ⇒ 竞速未赢时仍先守家（不升 priority=1）', () => {
    const w = makeWorld(43895744)
    playStraight(w)
    placeFence(w)
    const p = w.player!
    expect(southStrikeThreat(w, w.tanks[0]!)).toBe(false)
    expect(defendThreats(w).length).toBeGreaterThan(0)
    expect(safeDefendPickup(w, p, 12, 12)?.type).toBe('fence')
    const goals = inferGoals(w, PANEL_GOAL_OPTIONS)
    expect(goals.some((g) => g.type === GOAL_DEFEND)).toBe(true)
    expect(goals.some((g) => g.type === GOAL_PICKUP && g.priority === 1)).toBe(false)
    expect(goals[0]!.type).toBe(GOAL_DEFEND)
  })

  it('所有 DEFEND_VALUE_PICKUPS 集合成员均为四类高价值防守道具', () => {
    expect([...DEFEND_VALUE_PICKUPS].sort()).toEqual(['bomb', 'emp', 'fence', 'freeze'])
  })
})
