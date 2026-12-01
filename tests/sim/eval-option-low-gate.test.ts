import { describe, expect, it } from 'bun:test'
import { mcnemarExact, pairedLcbPp } from '../../tools/sim/eval-option-low-gate'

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

describe('P′-4c G3 statistics: paired LCB', () => {
  it('n=0 / n=1 的边界（不产生 NaN）', () => {
    expect(pairedLcbPp([])).toEqual({ meanPp: 0, sePp: 0, lcbPp: 0 })
    expect(pairedLcbPp([1])).toEqual({ meanPp: 100, sePp: 0, lcbPp: 100 })
  })

  it('全同差 ⇒ SE=0，下界=均值', () => {
    const r = pairedLcbPp([1, 1, 1, 1])
    expect(r.meanPp).toBeCloseTo(100, 10)
    expect(r.sePp).toBeCloseTo(0, 10)
    expect(r.lcbPp).toBeCloseTo(100, 10)
    const z = pairedLcbPp([0, 0, 0, 0])
    expect(z.lcbPp).toBeCloseTo(0, 10)
  })

  it('[1,-1,1,-1]：均值 0，SE=√(4/3)/2，LCB=−1.96·SE', () => {
    const r = pairedLcbPp([1, -1, 1, -1])
    expect(r.meanPp).toBeCloseTo(0, 10)
    expect(r.sePp).toBeCloseTo((Math.sqrt(4 / 3) / 2) * 100, 10)
    expect(r.lcbPp).toBeCloseTo(-1.96 * (Math.sqrt(4 / 3) / 2) * 100, 10)
  })

  it('正优势在小样本下也可能 LCB<0（判决必须等足量局）', () => {
    // 3 胜 1 负 1 平：均值 +40pp，但 SE 大 ⇒ 下界为负。
    const r = pairedLcbPp([1, 1, 1, -1, 0])
    expect(r.meanPp).toBeCloseTo(40, 10)
    expect(r.lcbPp).toBeLessThan(0)
  })
})
