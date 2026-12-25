import type { Replay, ReplayType } from '../../replay/types'

// ================================================================
// Pure list model for the Replay Browser (AGENTS §8: no DOM here).
//
// Kept out of the DOM component so the filtering contract is headlessly
// testable (tests/replay-browser-list.test.ts) and can be reused without
// touching rendering.
// ================================================================

/** Toggle-group filter keys used by the Replay Browser. */
export type ReplayFilterKey = 'all' | ReplayType | 'favorite'

/**
 * Apply the Replay Browser filters: the result-type / favorite toggle
 * group plus the optional stage dropdown (`null` = every stage).
 * The two are ANDed — a stage selection never widens the result set.
 */
export function filterReplays(
  replays: readonly Replay[],
  type: ReplayFilterKey,
  stage: number | null,
): Replay[] {
  let out: Replay[] = replays.slice()
  if (type === 'favorite') out = out.filter((r) => r.isFavorite)
  else if (type !== 'all') out = out.filter((r) => r.type === type)
  if (stage !== null) out = out.filter((r) => r.metadata.stage === stage)
  return out
}

/** Card duration — always whole seconds (`42s`, `137s`). */
export function formatReplayDuration(ms: number): string {
  return `${Math.max(0, Math.floor(ms / 1000))}s`
}
