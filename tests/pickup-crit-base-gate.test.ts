/**
 * pickup-crit-base-gate.test.ts — DEFEND 期基地濒危时不得为低/中价值道具离开守位。
 *
 * 背景（x202 g178，用户口径 2026-12-14）：接管时基地只剩 6 血，规则仍切去 5 格外捡
 * `tank`（中价值），基地随即归零。机制漏洞是 `goal-pickup.ts::bestPickup` 的兜底
 * `d <= near` 对**任何类型**放行——DEFEND 时调用方已把 `mediumTypes` 置成
 * `NO_PICKUPS`，中价值自己的分支被关掉，却被近半径收走。
 *
 * 门刻意窄：只卡 `o.defending && baseHp <= RULE_PICKUP_CRIT_BASE(缺省 10)`；
 * 整档禁 DEFEND 期的中价值在整局面板上 −4 胜，所以不能一刀切。
 */
import { describe, expect, it } from 'bun:test'
import { GRID } from '../src/constants'
import type { StageData } from '../src/types'
import { clearArena, makePowerUp, positionPlayer, seedWorld } from './helpers'
import { bestPickup, HIGH_VALUE_PICKUPS, NO_PICKUPS } from '../src/ai/rule/goal-pickup'

function arena(): StageData {
  const tiles: string[] = []
  for (let r = 0; r < GRID; r++) tiles.push('.'.repeat(GRID))
  // 标准基地格（2x2，cols 12-13 / rows 24-25）
  for (const [c, r] of [
    [12, 24],
    [13, 24],
    [12, 25],
    [13, 25],
  ] as const) {
    tiles[r] = tiles[r]!.slice(0, c) + 'E' + tiles[r]!.slice(c + 1)
  }
  return { id: 9911, name: 'pickup gate arena', tiles, enemies: ['basic'] }
}

function makeWorld(baseHp: number, col = 10, row = 10) {
  const world = seedWorld(7)
  world.state = 'playing'
  world.loadStageData(arena(), 0)
  clearArena(world)
  // `clearArena` 只清地形不改基地缓存；重新摆基地格并重建缓存。
  for (const [c, r] of [
    [12, 24],
    [13, 24],
    [12, 25],
    [13, 25],
  ] as const) {
    world.tileMap.set(c, r, 'base')
  }
  ;(world.tileMap as unknown as { rebuildBaseCache: () => void }).rebuildBaseCache()
  world.baseMaxHp = 120
  world.baseHp = baseHp
  positionPlayer(world, col, row, 'up')
  return world
}

const OPTS = {
  near: 8,
  far: 8,
  dest: { col: 10, row: 24 },
  maxDetour: 3,
  valueBonus: 4,
  highRadius: 8,
  highTypes: HIGH_VALUE_PICKUPS,
  lowTypes: NO_PICKUPS,
  lowRadius: 4,
  mediumTypes: NO_PICKUPS,
  defending: true,
} as const

describe('DEFEND 期拾取门控（g178）', () => {
  it('基地濒危 + DEFEND：5 格外的 tank 不捡', () => {
    const w = makeWorld(6)
    w.powerUps.push(makePowerUp(15, 10, 'tank'))
    expect(bestPickup(w, w.player!, { ...OPTS })).toBeNull()
  })

  it('基地濒危 + DEFEND：低价值（mine）同样不捡', () => {
    const w = makeWorld(6)
    w.powerUps.push(makePowerUp(12, 10, 'mine'))
    expect(bestPickup(w, w.player!, { ...OPTS })).toBeNull()
  })

  it('基地濒危 + DEFEND：高价值（bomb）仍可捡', () => {
    const w = makeWorld(6)
    w.powerUps.push(makePowerUp(15, 10, 'bomb'))
    const got = bestPickup(w, w.player!, { ...OPTS })
    expect(got?.type).toBe('bomb')
  })

  it('基地健康 + DEFEND：门不生效，tank 照旧可捡（窄门不误伤）', () => {
    const w = makeWorld(120)
    w.powerUps.push(makePowerUp(15, 10, 'tank'))
    const got = bestPickup(w, w.player!, { ...OPTS })
    expect(got?.type).toBe('tank')
  })

  it('非 DEFEND：即使基地濒危也照旧（门只看 DEFEND）', () => {
    const w = makeWorld(6)
    w.powerUps.push(makePowerUp(15, 10, 'tank'))
    const got = bestPickup(w, w.player!, { ...OPTS, defending: false })
    expect(got?.type).toBe('tank')
  })
})

describe('DEFEND 期低价值「不离开基地带」（g61）', () => {
  // g61：基地 77/120 已受损，规则仍去 6 格外拿 `repair@9,3`（离基地 24 格），
  // 被拖走后基地被 1025 装甲打穿。门 = DEFEND + 基地已受损 + d>5 + 离基地 >8。
  it('基地已受损 + DEFEND：又远又偏的 repair 不捡', () => {
    const w = makeWorld(77, 10, 10)
    w.powerUps.push(makePowerUp(16, 10, 'repair')) // d=6；离基地 |16-12|+|10-24|=18
    expect(bestPickup(w, w.player!, { ...OPTS })).toBeNull()
  })

  it('基地满血 + DEFEND：低价值也不再离位去捡（g183 1:23 用户口径：defend 远高于低价值拾取）', () => {
    const w = makeWorld(120, 10, 10)
    w.powerUps.push(makePowerUp(16, 10, 'repair'))
    expect(bestPickup(w, w.player!, { ...OPTS })).toBeNull()
  })

  it('基地已受损 + DEFEND：贴身（d≤5）的低价值仍捡', () => {
    const w = makeWorld(77, 10, 10)
    w.powerUps.push(makePowerUp(13, 10, 'mine')) // d=3
    const got = bestPickup(w, w.player!, { ...OPTS })
    expect(got?.type).toBe('mine')
  })

  it('基地已受损 + DEFEND：离基地 ≤8 格的远道具仍捡（守家顺手）', () => {
    const w = makeWorld(77, 10, 24)
    w.powerUps.push(makePowerUp(16, 24, 'mine')) // d=6；离基地 4
    const got = bestPickup(w, w.player!, { ...OPTS })
    expect(got?.type).toBe('mine')
  })

  it('基地已受损 + 非 DEFEND：照旧可捡（门只看 DEFEND）', () => {
    const w = makeWorld(77, 10, 10)
    // s36：满血不捡 repair；这里让玩家残血以单独验证 DEFEND 门。
    w.player!.hp = Math.max(1, w.player!.maxHp - 10)
    w.powerUps.push(makePowerUp(16, 10, 'repair'))
    const got = bestPickup(w, w.player!, { ...OPTS, defending: false })
    expect(got?.type).toBe('repair')
  })
})
