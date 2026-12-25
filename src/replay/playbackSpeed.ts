/**
 * playbackSpeed.ts — replay transport speed ladder.
 *
 * ↑ / ↓ step the replay's sim-time scale up/down in real time (see
 * ReplayController.handlePlaybackInput). Pure helpers extracted here so the
 * ladder is unit-testable headlessly (AGENTS §8: no DOM in unit tests).
 *
 * Speed is a PRESENTATION/LOOP concern, not World state: it changes how many
 * fixed-timestep ticks the accumulator drains per wall-clock frame, never the
 * ticks themselves — determinism (AGENTS §2.3) is untouched.
 */

/** The speed ladder, ordered slowest → fastest (mirrors the dropdown). */
export const REPLAY_SPEEDS = [0.5, 1, 1.5, 2, 4] as const

export type PlaybackSpeed = (typeof REPLAY_SPEEDS)[number]

/**
 * Step the current speed one notch up (+1) or down (−1) the ladder, clamped
 * at both ends. Unknown values clamp to the nearest end (0.5).
 */
export function cycleReplaySpeed(current: number, dir: 1 | -1): PlaybackSpeed {
  const idx = REPLAY_SPEEDS.indexOf(current as PlaybackSpeed)
  const base = idx < 0 ? 0 : idx
  const next = Math.max(0, Math.min(REPLAY_SPEEDS.length - 1, base + dir))
  return REPLAY_SPEEDS[next]
}
