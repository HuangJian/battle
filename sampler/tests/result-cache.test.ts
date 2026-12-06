import { describe, expect, it } from 'bun:test'
import { createResultCache } from '../agent/result-cache'

const buf = (n: number): Buffer => Buffer.alloc(n, n)

describe('ResultCache（LRU）', () => {
  it('put/get 返回同一 Buffer；get 计命中并 touch', () => {
    const cache = createResultCache({ maxBytes: 1024, maxItems: 2 })
    const a = buf(4)
    cache.put('a', a)
    expect(cache.get('missing')).toBeNull()
    expect(cache.stats()).toEqual({ items: 1, bytes: 4, hits: 0, evicted: 0 })
    expect(cache.get('a')).toBe(a)
    expect(cache.stats().hits).toBe(1)
  })

  it('同 key 覆盖不双计字节，也不把覆盖算成驱逐', () => {
    const cache = createResultCache({ maxBytes: 1024, maxItems: 2 })
    cache.put('a', buf(4))
    cache.put('a', buf(6))
    expect(cache.stats()).toEqual({ items: 1, bytes: 6, hits: 0, evicted: 0 })
    expect(cache.get('a')).not.toBeNull()
  })

  it('items 上限按 LRU 驱逐最旧；touch 把 key 移到 MRU', () => {
    const cache = createResultCache({ maxBytes: 1024, maxItems: 2 })
    const a = buf(1)
    const b = buf(2)
    const c = buf(3)
    cache.put('a', a)
    cache.put('b', b)
    expect(cache.touch('a')).toBe(true)
    cache.put('c', c)
    expect(cache.get('a')).toBe(a)
    expect(cache.get('b')).toBeNull()
    expect(cache.get('c')).toBe(c)
    expect(cache.stats()).toMatchObject({ items: 2, evicted: 1 })
    expect(cache.touch('missing')).toBe(false)
  })

  it('bytes 上限独立生效，且从最旧开始驱逐', () => {
    const cache = createResultCache({ maxBytes: 10, maxItems: 32 })
    cache.put('a', buf(6))
    cache.put('b', buf(6))
    expect(cache.get('a')).toBeNull()
    expect(cache.get('b')).not.toBeNull()
    expect(cache.stats()).toEqual({ items: 1, bytes: 6, hits: 1, evicted: 1 })
  })

  it('容量为 0 / NaN / 非整数一律拒绝构造', () => {
    expect(() => createResultCache({ maxBytes: 0, maxItems: 1 })).toThrow()
    expect(() => createResultCache({ maxBytes: Number.NaN, maxItems: 1 })).toThrow()
    expect(() => createResultCache({ maxBytes: 1024, maxItems: 0 })).toThrow()
    expect(() => createResultCache({ maxBytes: 1024, maxItems: Number.NaN })).toThrow()
    expect(() => createResultCache({ maxBytes: 1024, maxItems: 1.5 })).toThrow()
  })

  it('stats 是快照，修改返回值不会污染缓存', () => {
    const cache = createResultCache({ maxBytes: 1024, maxItems: 2 })
    cache.put('a', buf(3))
    const s = cache.stats()
    s.items = 99
    s.bytes = 99
    s.hits = 99
    s.evicted = 99
    expect(cache.stats()).toEqual({ items: 1, bytes: 3, hits: 0, evicted: 0 })
  })
})
