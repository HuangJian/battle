import { describe, it, expect } from 'bun:test'
import { World } from '../src/game/World'
import { cloneWorld, restoreWorld } from '../src/snapshot/WorldSerializer'
import { clearArena, seedWorld } from './helpers'

/**
 * Per-player super-item inventories (user spec):
 * each player tracks their OWN stock; when one player's stock of an item is
 * above 3 and the other has none, one unit may be shared for use.
 */
describe('per-player super stocks', () => {
  function world(): World {
    const w = seedWorld()
    w.startGame('classic', 'modern', 0)
    clearArena(w)
    return w
  }

  it('keeps P1 / P2 stocks independent', () => {
    const w = world()
    w.addSuperStock('guard', false, 2)
    w.addSuperStock('guard', true, 1)

    expect(w.superStock('guard', false)).toBe(2)
    expect(w.superStock('guard', true)).toBe(1)
  })

  it("uses the acting player's OWN stock first", () => {
    const w = world()
    w.addSuperStock('frenzy', false, 1)
    w.addSuperStock('frenzy', true, 6)

    expect(w.consumeSuperItem('frenzy', false)).toBe(true)
    expect(w.superStock('frenzy', false)).toBe(0)
    expect(w.superStock('frenzy', true)).toBe(6) // partner untouched
  })

  it('shares one unit from a partner holding more than 3', () => {
    const w = world()
    w.addSuperStock('rewind', false, 5)

    expect(w.consumeSuperItem('rewind', true)).toBe(true)
    expect(w.superStock('rewind', false)).toBe(4) // leaves at least 3 behind
    expect(w.superStock('rewind', true)).toBe(0)
  })

  it('does NOT share when the partner has 3 or fewer', () => {
    const w = world()
    w.addSuperStock('guard', false, 3)

    expect(w.consumeSuperItem('guard', true)).toBe(false)
    expect(w.superStock('guard', false)).toBe(3)
  })

  it('does NOT share when the acting player already has stock', () => {
    const w = world()
    w.addSuperStock('sacrifice', false, 9)
    w.addSuperStock('sacrifice', true, 1)

    expect(w.consumeSuperItem('sacrifice', true)).toBe(true)
    expect(w.superStock('sacrifice', true)).toBe(0)
    expect(w.superStock('sacrifice', false)).toBe(9)
  })

  it("snapshots both players' stocks (rewind-safe)", () => {
    const w = world()
    w.addSuperStock('guard', false, 4)
    w.addSuperStock('guard', true, 7)

    const restored = new World()
    restoreWorld(restored, cloneWorld(w))

    expect(restored.guardStock).toBe(4)
    expect(restored.guardStock2).toBe(7)
  })
})
