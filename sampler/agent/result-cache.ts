/**
 * 结果容器 LRU（W3-2）。原先住在 sampler-agent 的闭包里，命中/驱逐计数也散在 handler；
 * 抽出来后 handler 只调用 `get`，统计与 LRU touch 只有一套口径。
 *
 * 约束（与旧实现逐字节一致）：
 *  - 同 key 覆盖**不双计**字节；覆盖本身不算一次驱逐。
 *  - 驱逐按插入/最近使用顺序，从最旧开始，直到 items 与 bytes 双限额都满足。
 *  - `get` = 命中计数 + LRU touch；`touch` 只移动顺序，不计数（给纯 LRU 测试用）。
 */

export interface ResultCacheOptions {
  maxBytes: number
  maxItems: number
}

export interface ResultCacheStats {
  items: number
  bytes: number
  hits: number
  evicted: number
}

export interface ResultCache {
  put(key: string, buf: Buffer): void
  /** 命中返回同一 Buffer（零拷贝），同时计一次命中并把 key 移到 MRU。 */
  get(key: string): Buffer | null
  /** 只把已存在的 key 移到 MRU；返回是否存在。 */
  touch(key: string): boolean
  /** 代码切换时清空，防止旧代码结果按同 key 回放。 */
  clear(): void
  stats(): ResultCacheStats
}

interface Entry {
  buf: Buffer
  bytes: number
}

function assertCapacity(opts: ResultCacheOptions): void {
  if (!Number.isFinite(opts.maxBytes) || opts.maxBytes <= 0)
    throw new Error(`maxBytes must be a finite positive number, got ${String(opts.maxBytes)}`)
  if (!Number.isInteger(opts.maxItems) || opts.maxItems <= 0)
    throw new Error(`maxItems must be a positive integer, got ${String(opts.maxItems)}`)
}

export function createResultCache(opts: ResultCacheOptions): ResultCache {
  assertCapacity(opts)
  const maxBytes = opts.maxBytes
  const maxItems = opts.maxItems
  const entries = new Map<string, Entry>()
  let bytes = 0
  let hits = 0
  let evicted = 0

  function moveToMr(uKey: string): boolean {
    const entry = entries.get(uKey)
    if (!entry) return false
    entries.delete(uKey)
    entries.set(uKey, entry)
    return true
  }

  return {
    put(key, buf) {
      const prev = entries.get(key)
      if (prev) {
        bytes -= prev.bytes
        entries.delete(key)
      }
      entries.set(key, { buf, bytes: buf.length })
      bytes += buf.length
      while ((entries.size > maxItems || bytes > maxBytes) && entries.size > 0) {
        const oldest = entries.keys().next().value as string | undefined
        if (oldest === undefined) break
        const entry = entries.get(oldest)
        if (entry) bytes -= entry.bytes
        entries.delete(oldest)
        evicted++
      }
    },

    get(key) {
      const entry = entries.get(key)
      if (!entry) return null
      hits++
      moveToMr(key)
      return entry.buf
    },

    touch(key) {
      return moveToMr(key)
    },
    clear() {
      entries.clear()
      bytes = 0
    },

    stats() {
      return { items: entries.size, bytes, hits, evicted }
    },
  }
}

/**
 * 结果容器的**唯一出口**：同一个 buffer 既进缓存又发给客户端（零拷贝）。
 *
 * 2026-09-21 事故：同步路径曾把盖章副本放进缓存、原件发给客户端 ⇒ 同一局两个
 * elapsedSec。现在 elapsedSec 由导出器写定，出口只保证「缓存值 == 对外值」。
 */
export function serveResult(cache: ResultCache, key: string, buf: Buffer): Buffer {
  cache.put(key, buf)
  return buf
}
