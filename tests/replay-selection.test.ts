import { describe, expect, it } from 'bun:test'
import {
  allVisibleSelected,
  pruneSelection,
  toggleSelectAll,
} from '../src/presentation/ui/replaySelection'

// Bulk-selection state for the Replay Browser "Delete Selected" bar.
// Pure Set logic — no DOM, mirroring the headless convention (AGENTS §8).

describe('replay browser selection', () => {
  it('prunes selections that are no longer visible (filter switch / delete)', () => {
    const next = pruneSelection(new Set(['a', 'b', 'c']), ['b', 'd'])
    expect([...next].sort()).toEqual(['b'])
  })

  it('pruning against an empty visible list clears the selection', () => {
    expect(pruneSelection(new Set(['a', 'b']), []).size).toBe(0)
  })

  it('select-all adds every visible id and keeps prior picks', () => {
    const next = toggleSelectAll(new Set(['x']), ['a', 'b'])
    expect(next.has('x')).toBe(true)
    expect(next.has('a') && next.has('b')).toBe(true)
  })

  it('select-all flips to clear when every visible id is selected', () => {
    const next = toggleSelectAll(new Set(['a', 'b']), ['a', 'b'])
    expect(next.size).toBe(0)
  })

  it('select-all with an empty visible list leaves the selection untouched', () => {
    const next = toggleSelectAll(new Set(['a']), [])
    expect(next.has('a')).toBe(true)
    expect(next.size).toBe(1)
  })

  it('reports whether every visible id is selected', () => {
    expect(allVisibleSelected(new Set(['a', 'b']), ['a', 'b'])).toBe(true)
    expect(allVisibleSelected(new Set(['a']), ['a', 'b'])).toBe(false)
    // Empty view: nothing can be "all selected" (guards the button label).
    expect(allVisibleSelected(new Set(), [])).toBe(false)
  })

  it('never mutates the input selection', () => {
    const src = new Set(['a'])
    pruneSelection(src, [])
    toggleSelectAll(src, ['b'])
    expect([...src]).toEqual(['a'])
  })
})
