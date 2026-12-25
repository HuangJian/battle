import type { World } from './World'

// ================================================================
// Kill-credit routing — single source for "whose pool does this kill feed".
//
// P2 exists in exactly two modes: co-op (God ally) and dual supervise
// (both tanks God-driven). The mode gate MUST cover BOTH flags — gating on
// `coop` alone silently credited every dual-supervise P2 kill to P1
// (user report, 2026-12-22).
// ================================================================

/** Whether a kill by `ownerId` belongs to player 2's score pool. */
export function killerIsP2(w: World, ownerId: number): boolean {
  const p2 = w.player2
  return !!p2 && ownerId === p2.id && (w.coop || w.spectateDual)
}
