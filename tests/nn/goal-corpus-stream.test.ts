import { describe, expect, test } from 'bun:test'
import { buildGoalTokens, type LabelItem } from '../../tools/nn/export-goal-corpus-v2'

function label(type: number, col: number, row: number): LabelItem {
  return { type, targetCol: col, targetRow: row }
}

const clear = () => true

describe('S2 stream goal tokens', () => {
  test('canonical priority DEFEND > SHOOT > HUNT > CARVE > PICKUP > NAVIGATE > FREEZE', () => {
    const labels = [
      label(1, 10, 10), // PICKUP
      label(3, 2, 3), // DEFEND
      label(6, 4, 5), // SHOOT
      label(7, 5, 5), // HUNT
      label(5, 7, 8), // CARVE
      label(2, 9, 9), // NAVIGATE
      label(4, 11, 11), // FREEZE
    ]
    const out = buildGoalTokens(labels, 3, { col: 0, row: 0 }, clear, 2)
    expect(out.map((t) => t.type)).toEqual([3, 6, 7, 5])
    expect(out.every((t) => t.valid === 1)).toBe(true)
    // 当前拍 3 ⇒ 距下一个 10 拍边界还剩 7 拍。
    expect(out.map((t) => t.remaining)).toEqual([7, 7, 7, 7])
  })

  test('SHOOT/HUNT carry entity kind + slot; spatial goals carry cell', () => {
    const out = buildGoalTokens([label(6, 4, 5), label(3, 2, 3)], 10, { col: 1, row: 1 }, clear, 3)
    const shoot = out.find((t) => t.type === 6)!
    expect(shoot.type).toBe(6)
    expect(shoot.kind).toBe(2)
    expect(shoot.slot).toBe(3)
    expect(shoot.cell).toBe(5 * 26 + 4)
    expect([shoot.dx, shoot.dy, shoot.dist]).toEqual([3, 4, 7])
    expect(shoot.remaining).toBe(10)

    const defend = out.find((t) => t.type === 3)!
    expect(defend.type).toBe(3)
    expect(defend.kind).toBe(1)
    expect(defend.slot).toBe(255)
    expect(defend.cell).toBe(3 * 26 + 2)
  })

  test('no labels ⇒ four invalid padded tokens', () => {
    const out = buildGoalTokens(undefined, 9, { col: 3, row: 4 }, clear)
    expect(out).toHaveLength(4)
    for (const t of out) {
      expect(t.valid).toBe(0)
      expect(t.type).toBe(0)
      expect(t.kind).toBe(0)
      expect(t.cell).toBe(0xffff)
      expect(t.slot).toBe(255)
      expect(t.remaining).toBe(0)
    }
  })

  test('LOS is injected and out-of-board targets are skipped', () => {
    const out = buildGoalTokens(
      [label(3, 2, 3), label(5, 99, 99)],
      0,
      { col: 0, row: 0 },
      (_c0, _r0, c1, r1) => c1 === 2 && r1 === 3,
    )
    expect(out[0]!.los).toBe(1)
    expect(out[0]!.remaining).toBe(10)
    // 第二个目标越界被跳过，剩余槽位补空。
    expect(out[1]!.valid).toBe(0)
  })
})
