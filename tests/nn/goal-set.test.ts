import { describe, expect, it } from 'bun:test'
import {
  GOAL_SLOTS,
  GOAL_TYPE,
  compareGoalTokens,
  legalVertexCell,
  legalVertexIndex,
  packMatchKey,
  unpackMatchKey,
  type GoalToken,
} from '../../src/ai/rule/goal-set'

function token(partial: Partial<GoalToken>): GoalToken {
  return {
    type: GOAL_TYPE.NONE,
    targetKind: 0,
    cell: -1,
    slot: 0,
    matchKey: 0,
    valid: false,
    ...partial,
  }
}

describe('goal-set contract', () => {
  it('packs/unpacks matchKey without collision on the used range', () => {
    for (const tier of [0, 1, 4, 7]) {
      for (const bonus of [false, true]) {
        for (const cell26 of [0, 1, 25, 26, 337, 675]) {
          const key = packMatchKey(tier, bonus, cell26)
          expect(key).toBeLessThan(1 << 16)
          expect(unpackMatchKey(key)).toEqual({ tier, bonus, cell26 })
        }
      }
    }
  })

  it('keeps matchKey stable for 21/20-style wins (cell26 max 675)', () => {
    const key = packMatchKey(4, true, 675)
    expect(unpackMatchKey(key)).toEqual({ tier: 4, bonus: true, cell26: 675 })
  })

  it('maps legal 25x25 vertices and rejects the 26th row/col', () => {
    expect(legalVertexIndex(0, 0)).toBe(0)
    expect(legalVertexIndex(24, 24)).toBe(624)
    expect(legalVertexIndex(25, 0)).toBe(-1)
    expect(legalVertexIndex(0, 25)).toBe(-1)
    expect(legalVertexCell(0)).toEqual({ col: 0, row: 0 })
    expect(legalVertexCell(624)).toEqual({ col: 24, row: 24 })
    expect(legalVertexCell(-1)).toEqual({ col: -1, row: -1 })
  })

  it('orders DEFEND > PICKUP > SHOOT > HUNT > ATTACK > CARVE > NAVIGATE', () => {
    const types = [
      GOAL_TYPE.NAVIGATE,
      GOAL_TYPE.CARVE,
      GOAL_TYPE.ATTACK,
      GOAL_TYPE.HUNT,
      GOAL_TYPE.SHOOT,
      GOAL_TYPE.PICKUP,
      GOAL_TYPE.DEFEND,
    ]
    const sorted = types.map((type) => token({ type, valid: true })).sort(compareGoalTokens)
    expect(sorted.map((t) => t.type)).toEqual([
      GOAL_TYPE.DEFEND,
      GOAL_TYPE.PICKUP,
      GOAL_TYPE.SHOOT,
      GOAL_TYPE.HUNT,
      GOAL_TYPE.ATTACK,
      GOAL_TYPE.CARVE,
      GOAL_TYPE.NAVIGATE,
    ])
  })

  it('keeps four slots as the shared provisional capacity', () => {
    expect(GOAL_SLOTS).toBe(4)
  })
})
