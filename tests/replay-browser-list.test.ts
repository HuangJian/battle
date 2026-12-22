import { describe, it, expect } from 'bun:test'
import {
  filterReplays,
  formatReplayDuration,
  type ReplayFilterKey,
} from '../src/presentation/ui/replayList'
import type { Replay, ReplayType } from '../src/replay/types'

/**
 * Replay Browser list model — pure presentation logic (AGENTS §8).
 *
 * User-facing contract changes pinned here:
 *  1. card duration is always whole SECONDS (`42s` / `137s`), never minutes;
 *  2. the list can be filtered by stage in addition to the result-type /
 *     favorite toggle group.
 */

function makeReplay(
  id: string,
  type: ReplayType,
  stage: number,
  isFavorite = false,
  durationMs = 0,
): Replay {
  return {
    id,
    type,
    isFavorite,
    durationMs,
    metadata: { stage },
  } as unknown as Replay
}

describe('formatReplayDuration', () => {
  it('renders whole seconds', () => {
    expect(formatReplayDuration(0)).toBe('0s')
    expect(formatReplayDuration(999)).toBe('0s')
    expect(formatReplayDuration(1000)).toBe('1s')
    expect(formatReplayDuration(42_000)).toBe('42s')
  })

  it('never switches to minutes at/above 60s (was `01m`)', () => {
    expect(formatReplayDuration(60_000)).toBe('60s')
    expect(formatReplayDuration(65_000)).toBe('65s')
    expect(formatReplayDuration(3_599_000)).toBe('3599s')
  })

  it('clamps negative durations instead of rendering `-1s`', () => {
    expect(formatReplayDuration(-5)).toBe('0s')
  })
})

describe('filterReplays', () => {
  const list: Replay[] = [
    makeReplay('a', 'clear', 0),
    makeReplay('b', 'died', 0, true),
    makeReplay('c', 'base', 1),
    makeReplay('d', 'timeout', 1, true),
    makeReplay('e', 'clear', 2),
  ]

  it('all returns every replay untouched', () => {
    expect(filterReplays(list, 'all', null).map((r) => r.id)).toEqual(['a', 'b', 'c', 'd', 'e'])
  })

  it('filters by result type', () => {
    expect(filterReplays(list, 'clear', null).map((r) => r.id)).toEqual(['a', 'e'])
    expect(filterReplays(list, 'died', null).map((r) => r.id)).toEqual(['b'])
  })

  it('favorite keeps only favorited replays', () => {
    expect(filterReplays(list, 'favorite', null).map((r) => r.id)).toEqual(['b', 'd'])
  })

  it('filters by stage (null = every stage)', () => {
    expect(filterReplays(list, 'all', 0).map((r) => r.id)).toEqual(['a', 'b'])
    expect(filterReplays(list, 'all', 1).map((r) => r.id)).toEqual(['c', 'd'])
    expect(filterReplays(list, 'all', 99)).toEqual([])
  })

  it('combines type/favorite with stage', () => {
    const clear: ReplayFilterKey = 'clear'
    expect(filterReplays(list, clear, 0).map((r) => r.id)).toEqual(['a'])
    expect(filterReplays(list, clear, 1)).toEqual([])
    expect(filterReplays(list, 'favorite', 1).map((r) => r.id)).toEqual(['d'])
  })
})
