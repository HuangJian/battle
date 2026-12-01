import { describe, expect, it } from 'bun:test'
import { mcnemarExact } from '../../tools/sim/eval-option-low-gate'

describe('P′-4c gate statistics: McNemar exact', () => {
  it('无不一致对 ⇒ p=1', () => {
    expect(mcnemarExact(0, 0)).toBe(1)
  })

  it('两侧对称且完全一致 ⇒ p=1', () => {
    expect(mcnemarExact(7, 7)).toBeCloseTo(1, 10)
    expect(mcnemarExact(3, 9)).toBeCloseTo(mcnemarExact(9, 3), 12)
  })

  it('b=10,c=2 ⇒ 2·(1+12+66)/2^12 = 0.038574', () => {
    expect(mcnemarExact(10, 2)).toBeCloseTo(158 / 4096, 10)
  })

  it('大样本单侧主导 ⇒ p 很小但不为 0（数值稳定）', () => {
    const p = mcnemarExact(60, 10)
    expect(p).toBeGreaterThan(0)
    expect(p).toBeLessThan(1e-9)
  })
})
