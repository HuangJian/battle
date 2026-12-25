import { describe, it, expect } from 'bun:test'
import { defaultMenuCursor, menuRowCount, menuRowIndex } from '../src/game/UIState'

/**
 * Start-menu default row contract: NEW GAME.
 *
 * On page load (and whenever the menu reopens) the highlighted row is the
 * start action, so Enter immediately begins a fresh run. A resumable manual
 * snapshot only adds a RESUME row above it — navigable, but never the
 * default, so pressing Enter can't silently continue an old save.
 *
 * The boot path itself is DOM-bound (GameLoop.start), so the regression
 * surface is the extracted pure helper in src/game/UIState.ts — the same
 * pattern as tests/recovery-screen-flow.test.ts for uiFlowGates.
 */
describe('start-menu default cursor', () => {
  it('is the NEW GAME (start-row) index with and without RESUME', () => {
    expect(defaultMenuCursor(false)).toBe(menuRowIndex('start-row', false))
    expect(defaultMenuCursor(true)).toBe(menuRowIndex('start-row', true))
  })

  it('never defaults to the RESUME row (Enter must not auto-continue)', () => {
    expect(defaultMenuCursor(true)).not.toBe(menuRowIndex('resume', true))
  })

  it('stays a valid navigable row index in both layouts', () => {
    for (const hasResume of [false, true]) {
      const idx = defaultMenuCursor(hasResume)
      expect(idx).toBeGreaterThanOrEqual(0)
      expect(idx).toBeLessThan(menuRowCount(hasResume))
    }
  })
})
