import { describe, it, expect } from 'bun:test'
import { TileMap } from '../../src/game/TileMap'
import { SlotMemo, TileBufferMemo, TileKeyMemo, TileValueMemo } from '../../src/ai/rule/core/memo'

function bump(tm: TileMap): void {
  tm.revision += 1
}

describe('Rule AI memo tool (P8a)', () => {
  it('SlotMemo hits same tileMap/revision/keys and invalidates on revision change', () => {
    const tm = new TileMap()
    const memo = new SlotMemo<number>(8, 2)
    expect(memo.get(tm, 1, null, 10, 20)).toBeUndefined()
    memo.set(tm, 1, 42, null, 10, 20)
    expect(memo.get(tm, 1, null, 10, 20)).toBe(42)
    expect(memo.get(tm, 1, null, 10, 21)).toBeUndefined()
    bump(tm)
    expect(memo.get(tm, 1, null, 10, 20)).toBeUndefined()
  })

  it('SlotMemo separates different tileMaps with the same revision and keys', () => {
    const a = new TileMap()
    const b = new TileMap()
    const memo = new SlotMemo<number>(4, 1)
    memo.set(a, 0, 7, null, 3)
    expect(memo.get(a, 0, null, 3)).toBe(7)
    expect(memo.get(b, 0, null, 3)).toBeUndefined()
    memo.set(b, 0, 9, null, 3)
    // 同槽位覆盖只导致 miss/重算，绝不把 b 的值误命中给 a。
    expect(memo.get(a, 0, null, 3)).toBeUndefined()
    expect(memo.get(b, 0, null, 3)).toBe(9)
  })

  it('SlotMemo separates reference keys (same identity + coords required)', () => {
    const tm = new TileMap()
    const memo = new SlotMemo<number>(4, 1)
    const e1 = { x: 1 }
    const e2 = { x: 1 }
    memo.set(tm, 0, 1, e1, 1)
    expect(memo.get(tm, 0, e2, 1)).toBeUndefined()
    expect(memo.get(tm, 0, e1, 1)).toBe(1)
  })

  it('TileValueMemo rebuilds on revision or tileMap change, not on hits', () => {
    const a = new TileMap()
    const b = new TileMap()
    const memo = new TileValueMemo<number>()
    let builds = 0
    const build = (_tm: TileMap): number => {
      builds += 1
      return builds
    }
    expect(memo.get(a, build)).toBe(1)
    expect(memo.get(a, build)).toBe(1)
    expect(builds).toBe(1)
    bump(a)
    expect(memo.get(a, build)).toBe(2)
    expect(memo.get(b, build)).toBe(3)
    expect(memo.get(b, build)).toBe(3)
  })

  it('TileKeyMemo is bounded and invalidates per tileMap+revision', () => {
    const a = new TileMap()
    const b = new TileMap()
    const memo = new TileKeyMemo<number, string>(2)
    memo.set(a, 1, 'a1')
    memo.set(a, 2, 'a2')
    expect(memo.get(a, 1)).toBe('a1')
    // Third distinct key clears the generation (bounded capacity).
    memo.set(a, 3, 'a3')
    expect(memo.get(a, 1)).toBeUndefined()
    expect(memo.get(a, 3)).toBe('a3')
    // Different tileMap with same revision does not see a's entries.
    expect(memo.get(b, 3)).toBeUndefined()
    memo.set(a, 4, 'a4')
    bump(a)
    expect(memo.get(a, 4)).toBeUndefined()
  })

  it('TileBufferMemo refills only when tileMap/revision changes', () => {
    const tm = new TileMap()
    const buf = new TileBufferMemo(new Uint8Array(4))
    const first = buf.ensure(tm, 0)
    first[2] = 9
    expect(buf.ensure(tm, 0)).toBe(first)
    expect(buf.ensure(tm, 0)[2]).toBe(9)
    bump(tm)
    const second = buf.ensure(tm, 0)
    expect(second[2]).toBe(0)
  })
})
