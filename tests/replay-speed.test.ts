import { describe, expect, it } from 'bun:test'
import { cycleReplaySpeed, REPLAY_SPEEDS } from '../src/replay/playbackSpeed'

describe('cycleReplaySpeed', () => {
  it('steps up and down the ladder', () => {
    expect(cycleReplaySpeed(1, 1)).toBe(1.5)
    expect(cycleReplaySpeed(1.5, -1)).toBe(1)
    expect(cycleReplaySpeed(0.5, 1)).toBe(1)
    expect(cycleReplaySpeed(4, -1)).toBe(2)
  })

  it('clamps at both ends', () => {
    expect(cycleReplaySpeed(0.5, -1)).toBe(0.5)
    expect(cycleReplaySpeed(4, 1)).toBe(4)
  })

  it('covers the dropdown options exactly', () => {
    expect([...REPLAY_SPEEDS]).toEqual([0.5, 1, 1.5, 2, 4])
  })
})
