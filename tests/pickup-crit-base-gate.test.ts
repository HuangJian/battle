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
  return { id: 9911, name: 'pickup gate arena', tiles, enemies: ['basic'] }
}

function makeWorld(baseHp: number) {
  const world = seedWorld(7)
  world.state = 'playing'
  world.loadStageData(arena(), 0)
  clearArena(world)
  world.baseHp = baseHp
  positionPlayer(world, 10, 10, 'up')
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
