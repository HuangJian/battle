import type { ReplayID } from '../../replay/types'

// ================================================================
// Pure selection logic for the Replay Browser bulk actions
// (select-all / delete-selected). Kept out of the DOM component so
// it can be unit-tested headlessly (AGENTS §8) and reused without
// touching rendering.
//
// All functions are immutable: they take the current Set and return
// a new one, so callers assign the result back to their state.
// ================================================================

/**
 * Drop selections that are no longer visible. Called after every list
 * refresh (filter switch, favorite toggle, single/bulk delete) so the
 * "selected" count can never include an off-screen entry — deleting
 * always removes exactly what the user can see checked.
 */
export function pruneSelection(
  selected: ReadonlySet<ReplayID>,
  visible: readonly ReplayID[],
): Set<ReplayID> {
  const vis = new Set(visible)
  const out = new Set<ReplayID>()
  for (const id of selected) {
    if (vis.has(id)) out.add(id)
  }
  return out
}

/**
 * Toggle "select all": when EVERY visible replay is already selected,
 * clear the whole selection; otherwise select every visible replay
 * (keeping any previous picks). An empty visible list is a no-op so
 * the button label never promises a selection it cannot make.
 */
export function toggleSelectAll(
  selected: ReadonlySet<ReplayID>,
  visible: readonly ReplayID[],
): Set<ReplayID> {
  const out = new Set(selected)
  let allSelected = visible.length > 0
  for (const id of visible) {
    if (!selected.has(id)) {
      allSelected = false
      break
    }
  }
  if (allSelected) {
    for (const id of visible) out.delete(id)
  } else {
    for (const id of visible) out.add(id)
  }
  return out
}

/** Whether the "select all" control should act as "clear selection". */
export function allVisibleSelected(
  selected: ReadonlySet<ReplayID>,
  visible: readonly ReplayID[],
): boolean {
  if (visible.length === 0) return false
  for (const id of visible) {
    if (!selected.has(id)) return false
  }
  return true
}
