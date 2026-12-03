import { describe, expect, it } from 'bun:test'
import { genId, withFrozenIdCounterForDiagnostics } from '../../src/game/ids'

describe('withFrozenIdCounterForDiagnostics', () => {
  it('replays the same id sequence for consecutive branches and restores the counter', () => {
    const marker = genId()
    const a = withFrozenIdCounterForDiagnostics(() => [genId(), genId()])
    const b = withFrozenIdCounterForDiagnostics(() => [genId(), genId()])
    expect(a).toEqual(b)
    // Restored to the entry value: the next allocation replays a[0]. Safe here
    // because branch entities are discarded (diagnostic-only helper).
    expect(genId()).toBe(a[0])
    expect(a[0]).toBeGreaterThan(marker)
  })
})
