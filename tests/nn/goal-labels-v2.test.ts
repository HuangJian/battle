import { describe, expect, it } from 'bun:test'
import {
  fixDefendShootLabels,
  fixDefendThreatLabels,
  type Label,
} from '../../tools/nn/export-goal-labels-v2'

const NAVIGATE = 2
const DEFEND = 3
const SHOOT = 6
const HUNT = 7

function label(type: number, col: number, meta: Label['meta'] = {}): Label {
  return { type, target: { col, row: 24 }, meta }
}

describe('export-goal-labels-v2 的 DEFEND+SHOOT 修正', () => {
  it('DEFEND+SHOOT 且无 HUNT ⇒ SHOOT 改写成 HUNT，保留目标与元数据', () => {
    const byType = new Map<number, Label>([
      [DEFEND, label(DEFEND, 12)],
      [SHOOT, label(SHOOT, 8, { hit: 1, matchKey: 42 })],
    ])
    fixDefendShootLabels(byType)
    expect(byType.has(SHOOT)).toBe(false)
    expect(byType.get(HUNT)).toEqual({
      type: HUNT,
      target: { col: 8, row: 24 },
      meta: { hit: 1, matchKey: 42 },
    })
    expect(byType.get(DEFEND)?.target).toEqual({ col: 12, row: 24 })
  })

  it('DEFEND+SHOOT+HUNT ⇒ 只删除 SHOOT，原 HUNT 不变', () => {
    const hunt = label(HUNT, 9, { matchKey: 7 })
    const byType = new Map<number, Label>([
      [DEFEND, label(DEFEND, 12)],
      [SHOOT, label(SHOOT, 8)],
      [HUNT, hunt],
    ])
    fixDefendShootLabels(byType)
    expect(byType.has(SHOOT)).toBe(false)
    expect(byType.get(HUNT)).toBe(hunt)
  })

  it('没有 DEFEND 或没有 SHOOT 时不变', () => {
    const noDefend = new Map<number, Label>([
      [SHOOT, label(SHOOT, 8)],
      [HUNT, label(HUNT, 9)],
    ])
    fixDefendShootLabels(noDefend)
    expect([...noDefend.keys()].sort((a, b) => a - b)).toEqual([SHOOT, HUNT])

    const noShoot = new Map<number, Label>([[DEFEND, label(DEFEND, 12)]])
    fixDefendShootLabels(noShoot)
    expect([...noShoot.keys()]).toEqual([DEFEND])
  })
})

describe('export-goal-labels-v2 的 DEFEND 必须配威胁 HUNT', () => {
  it('裸 DEFEND+NAVIGATE ⇒ 补上指向威胁敌人的 HUNT', () => {
    const byType = new Map<number, Label>([
      [NAVIGATE, label(NAVIGATE, 10)],
      [DEFEND, label(DEFEND, 12)],
    ])
    fixDefendThreatLabels(byType, { id: 137, col: 25, row: 23, level: 'none', bonus: false })
    expect(byType.has(NAVIGATE)).toBe(true)
    expect(byType.has(DEFEND)).toBe(true)
    const hunt = byType.get(HUNT)!
    expect(hunt.target).toEqual({ col: 25, row: 23 })
    expect(hunt.meta.targetEnemyId).toBe(137)
    expect(hunt.meta.defend).toBe(true)
  })

  it('DEFEND 没有威胁敌人 ⇒ 删除 DEFEND，不留裸防守', () => {
    const byType = new Map<number, Label>([
      [NAVIGATE, label(NAVIGATE, 10)],
      [DEFEND, label(DEFEND, 12)],
    ])
    fixDefendThreatLabels(byType, null)
    expect(byType.has(DEFEND)).toBe(false)
    expect(byType.has(HUNT)).toBe(false)
    expect(byType.has(NAVIGATE)).toBe(true)
  })

  it('已有 HUNT 但目标不是威胁 ⇒ 改成威胁目标', () => {
    const byType = new Map<number, Label>([
      [DEFEND, label(DEFEND, 12)],
      [HUNT, label(HUNT, 5, { matchKey: 1 })],
    ])
    fixDefendThreatLabels(byType, { id: 137, col: 25, row: 23, level: 'none', bonus: false })
    expect(byType.get(HUNT)!.target).toEqual({ col: 25, row: 23 })
    expect(byType.get(HUNT)!.meta.targetEnemyId).toBe(137)
  })
})
