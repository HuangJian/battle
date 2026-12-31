/**
 * core/memo.ts — Rule AI 模块级派生缓存的统一工具（plan/rule-ai-simplification P8a，D4=B）。
 *
 * 约定（所有缓存都只返回只读结果，调用方不得修改缓存值）：
 *   · 键 = tileMap 身份 + tileMap.revision + 其余输入；同进程多 World 即使 revision
 *     相同也不会串（按 tileMap 对象身份比较，不按 revision 数值单独命中）；
 *   · 有界容量：槽位在构造时定长，空间 O(capacity)，不随时间增长；
 *   · 热路径零分配： get/set 只做标量比较与数组赋值，不创建对象/数组/闭包。
 *
 * 纯 scratch（队列/工作体）不进入本工具；各文件以「P8a 登记 scratch」注释登记。
 */
import type { TileMap } from '../../../game/TileMap'

const MAX_KEYS = 12

/**
 * 定长直接映射槽位缓存（引用键 + 最多 12 个数值键）。
 * 槽位由调用方按既有哈希公式算好传入；碰撞直接覆盖（纯缓存，重算结果相同）。
 */
export class SlotMemo<V> {
  private readonly tm: (TileMap | null)[]
  private readonly rev: Float64Array
  private readonly ref: (object | null)[]
  private readonly keys: Float64Array
  private readonly vals: (V | undefined)[]
  private readonly width: number

  constructor(capacity: number, keyWidth: number) {
    if (keyWidth > MAX_KEYS) throw new Error(`SlotMemo keyWidth > ${MAX_KEYS}`)
    this.width = keyWidth
    this.tm = Array.from({ length: capacity }, () => null)
    this.rev = new Float64Array(capacity)
    this.ref = Array.from({ length: capacity }, () => null)
    this.keys = new Float64Array(capacity * keyWidth)
    this.vals = Array.from({ length: capacity }, () => undefined)
  }

  get(
    tm: TileMap,
    slot: number,
    ref: object | null = null,
    k0 = 0,
    k1 = 0,
    k2 = 0,
    k3 = 0,
    k4 = 0,
    k5 = 0,
    k6 = 0,
    k7 = 0,
    k8 = 0,
    k9 = 0,
    k10 = 0,
    k11 = 0,
  ): V | undefined {
    if (this.tm[slot] !== tm || this.rev[slot] !== tm.revision || this.ref[slot] !== ref) {
      return undefined
    }
    const base = slot * this.width
    const ks = this.keys
    if (this.width > 0 && ks[base] !== k0) return undefined
    if (this.width > 1 && ks[base + 1] !== k1) return undefined
    if (this.width > 2 && ks[base + 2] !== k2) return undefined
    if (this.width > 3 && ks[base + 3] !== k3) return undefined
    if (this.width > 4 && ks[base + 4] !== k4) return undefined
    if (this.width > 5 && ks[base + 5] !== k5) return undefined
    if (this.width > 6 && ks[base + 6] !== k6) return undefined
    if (this.width > 7 && ks[base + 7] !== k7) return undefined
    if (this.width > 8 && ks[base + 8] !== k8) return undefined
    if (this.width > 9 && ks[base + 9] !== k9) return undefined
    if (this.width > 10 && ks[base + 10] !== k10) return undefined
    if (this.width > 11 && ks[base + 11] !== k11) return undefined
    return this.vals[slot]
  }

  set(
    tm: TileMap,
    slot: number,
    value: V,
    ref: object | null = null,
    k0 = 0,
    k1 = 0,
    k2 = 0,
    k3 = 0,
    k4 = 0,
    k5 = 0,
    k6 = 0,
    k7 = 0,
    k8 = 0,
    k9 = 0,
    k10 = 0,
    k11 = 0,
  ): void {
    this.tm[slot] = tm
    this.rev[slot] = tm.revision
    this.ref[slot] = ref
    const base = slot * this.width
    const ks = this.keys
    if (this.width > 0) ks[base] = k0
    if (this.width > 1) ks[base + 1] = k1
    if (this.width > 2) ks[base + 2] = k2
    if (this.width > 3) ks[base + 3] = k3
    if (this.width > 4) ks[base + 4] = k4
    if (this.width > 5) ks[base + 5] = k5
    if (this.width > 6) ks[base + 6] = k6
    if (this.width > 7) ks[base + 7] = k7
    if (this.width > 8) ks[base + 8] = k8
    if (this.width > 9) ks[base + 9] = k9
    if (this.width > 10) ks[base + 10] = k10
    if (this.width > 11) ks[base + 11] = k11
    this.vals[slot] = value
  }
}

/**
 * 定宽特化 SlotMemo（P10 性能）：键比较硬编码宽度、省去逐键 `width > N` 分支与默认参数展开。
 * 与通用 `SlotMemo` 语义逐项一致（同一槽位/同一键 = 同一结果）。
 */
class SlotMemoFixed<V> {
  protected readonly tm: (TileMap | null)[]
  protected readonly rev: Float64Array
  protected readonly ref: (object | null)[]
  protected readonly keys: Float64Array
  protected readonly vals: (V | undefined)[]
  protected readonly width: number
  constructor(capacity: number, keyWidth: number) {
    this.width = keyWidth
    this.tm = Array.from({ length: capacity }, () => null)
    this.rev = new Float64Array(capacity)
    this.ref = Array.from({ length: capacity }, () => null)
    this.keys = new Float64Array(capacity * keyWidth)
    this.vals = Array.from({ length: capacity }, () => undefined)
  }
}

export class SlotMemo2<V> extends SlotMemoFixed<V> {
  constructor(capacity: number) {
    super(capacity, 2)
  }
  get(tm: TileMap, slot: number, ref: object | null = null, k0 = 0, k1 = 0): V | undefined {
    if (this.tm[slot] !== tm || this.rev[slot] !== tm.revision || this.ref[slot] !== ref) {
      return undefined
    }
    const base = slot * 2
    const ks = this.keys
    if (ks[base] !== k0 || ks[base + 1] !== k1) return undefined
    return this.vals[slot]
  }
  set(tm: TileMap, slot: number, value: V, ref: object | null = null, k0 = 0, k1 = 0): void {
    this.tm[slot] = tm
    this.rev[slot] = tm.revision
    this.ref[slot] = ref
    const base = slot * 2
    const ks = this.keys
    ks[base] = k0
    ks[base + 1] = k1
    this.vals[slot] = value
  }
}

export class SlotMemo3<V> extends SlotMemoFixed<V> {
  constructor(capacity: number) {
    super(capacity, 3)
  }
  get(tm: TileMap, slot: number, ref: object | null = null, k0 = 0, k1 = 0, k2 = 0): V | undefined {
    if (this.tm[slot] !== tm || this.rev[slot] !== tm.revision || this.ref[slot] !== ref) {
      return undefined
    }
    const base = slot * 3
    const ks = this.keys
    if (ks[base] !== k0 || ks[base + 1] !== k1 || ks[base + 2] !== k2) return undefined
    return this.vals[slot]
  }
  set(
    tm: TileMap,
    slot: number,
    value: V,
    ref: object | null = null,
    k0 = 0,
    k1 = 0,
    k2 = 0,
  ): void {
    this.tm[slot] = tm
    this.rev[slot] = tm.revision
    this.ref[slot] = ref
    const base = slot * 3
    const ks = this.keys
    ks[base] = k0
    ks[base + 1] = k1
    ks[base + 2] = k2
    this.vals[slot] = value
  }
}

export class SlotMemo6<V> extends SlotMemoFixed<V> {
  constructor(capacity: number) {
    super(capacity, 6)
  }
  get(
    tm: TileMap,
    slot: number,
    ref: object | null = null,
    k0 = 0,
    k1 = 0,
    k2 = 0,
    k3 = 0,
    k4 = 0,
    k5 = 0,
  ): V | undefined {
    if (this.tm[slot] !== tm || this.rev[slot] !== tm.revision || this.ref[slot] !== ref) {
      return undefined
    }
    const base = slot * 6
    const ks = this.keys
    if (ks[base] !== k0 || ks[base + 1] !== k1 || ks[base + 2] !== k2) return undefined
    if (ks[base + 3] !== k3 || ks[base + 4] !== k4 || ks[base + 5] !== k5) return undefined
    return this.vals[slot]
  }
  set(
    tm: TileMap,
    slot: number,
    value: V,
    ref: object | null = null,
    k0 = 0,
    k1 = 0,
    k2 = 0,
    k3 = 0,
    k4 = 0,
    k5 = 0,
  ): void {
    this.tm[slot] = tm
    this.rev[slot] = tm.revision
    this.ref[slot] = ref
    const base = slot * 6
    const ks = this.keys
    ks[base] = k0
    ks[base + 1] = k1
    ks[base + 2] = k2
    ks[base + 3] = k3
    ks[base + 4] = k4
    ks[base + 5] = k5
    this.vals[slot] = value
  }
}

export class SlotMemo8<V> extends SlotMemoFixed<V> {
  constructor(capacity: number) {
    super(capacity, 8)
  }
  get(
    tm: TileMap,
    slot: number,
    ref: object | null = null,
    k0 = 0,
    k1 = 0,
    k2 = 0,
    k3 = 0,
    k4 = 0,
    k5 = 0,
    k6 = 0,
    k7 = 0,
  ): V | undefined {
    if (this.tm[slot] !== tm || this.rev[slot] !== tm.revision || this.ref[slot] !== ref) {
      return undefined
    }
    const base = slot * 8
    const ks = this.keys
    if (ks[base] !== k0 || ks[base + 1] !== k1 || ks[base + 2] !== k2 || ks[base + 3] !== k3) {
      return undefined
    }
    if (ks[base + 4] !== k4 || ks[base + 5] !== k5 || ks[base + 6] !== k6 || ks[base + 7] !== k7) {
      return undefined
    }
    return this.vals[slot]
  }
  set(
    tm: TileMap,
    slot: number,
    value: V,
    ref: object | null = null,
    k0 = 0,
    k1 = 0,
    k2 = 0,
    k3 = 0,
    k4 = 0,
    k5 = 0,
    k6 = 0,
    k7 = 0,
  ): void {
    this.tm[slot] = tm
    this.rev[slot] = tm.revision
    this.ref[slot] = ref
    const base = slot * 8
    const ks = this.keys
    ks[base] = k0
    ks[base + 1] = k1
    ks[base + 2] = k2
    ks[base + 3] = k3
    ks[base + 4] = k4
    ks[base + 5] = k5
    ks[base + 6] = k6
    ks[base + 7] = k7
    this.vals[slot] = value
  }
}

export class SlotMemo10<V> extends SlotMemoFixed<V> {
  constructor(capacity: number) {
    super(capacity, 10)
  }
  get(
    tm: TileMap,
    slot: number,
    ref: object | null = null,
    k0 = 0,
    k1 = 0,
    k2 = 0,
    k3 = 0,
    k4 = 0,
    k5 = 0,
    k6 = 0,
    k7 = 0,
    k8 = 0,
    k9 = 0,
  ): V | undefined {
    if (this.tm[slot] !== tm || this.rev[slot] !== tm.revision || this.ref[slot] !== ref) {
      return undefined
    }
    const base = slot * 10
    const ks = this.keys
    if (
      ks[base] !== k0 ||
      ks[base + 1] !== k1 ||
      ks[base + 2] !== k2 ||
      ks[base + 3] !== k3 ||
      ks[base + 4] !== k4
    ) {
      return undefined
    }
    if (
      ks[base + 5] !== k5 ||
      ks[base + 6] !== k6 ||
      ks[base + 7] !== k7 ||
      ks[base + 8] !== k8 ||
      ks[base + 9] !== k9
    ) {
      return undefined
    }
    return this.vals[slot]
  }
  set(
    tm: TileMap,
    slot: number,
    value: V,
    ref: object | null = null,
    k0 = 0,
    k1 = 0,
    k2 = 0,
    k3 = 0,
    k4 = 0,
    k5 = 0,
    k6 = 0,
    k7 = 0,
    k8 = 0,
    k9 = 0,
  ): void {
    this.tm[slot] = tm
    this.rev[slot] = tm.revision
    this.ref[slot] = ref
    const base = slot * 10
    const ks = this.keys
    ks[base] = k0
    ks[base + 1] = k1
    ks[base + 2] = k2
    ks[base + 3] = k3
    ks[base + 4] = k4
    ks[base + 5] = k5
    ks[base + 6] = k6
    ks[base + 7] = k7
    ks[base + 8] = k8
    ks[base + 9] = k9
    this.vals[slot] = value
  }
}

export class SlotMemo11<V> extends SlotMemoFixed<V> {
  constructor(capacity: number) {
    super(capacity, 11)
  }
  get(
    tm: TileMap,
    slot: number,
    ref: object | null = null,
    k0 = 0,
    k1 = 0,
    k2 = 0,
    k3 = 0,
    k4 = 0,
    k5 = 0,
    k6 = 0,
    k7 = 0,
    k8 = 0,
    k9 = 0,
    k10 = 0,
  ): V | undefined {
    if (this.tm[slot] !== tm || this.rev[slot] !== tm.revision || this.ref[slot] !== ref) {
      return undefined
    }
    const base = slot * 11
    const ks = this.keys
    if (
      ks[base] !== k0 ||
      ks[base + 1] !== k1 ||
      ks[base + 2] !== k2 ||
      ks[base + 3] !== k3 ||
      ks[base + 4] !== k4
    ) {
      return undefined
    }
    if (
      ks[base + 5] !== k5 ||
      ks[base + 6] !== k6 ||
      ks[base + 7] !== k7 ||
      ks[base + 8] !== k8 ||
      ks[base + 9] !== k9 ||
      ks[base + 10] !== k10
    ) {
      return undefined
    }
    return this.vals[slot]
  }
  set(
    tm: TileMap,
    slot: number,
    value: V,
    ref: object | null = null,
    k0 = 0,
    k1 = 0,
    k2 = 0,
    k3 = 0,
    k4 = 0,
    k5 = 0,
    k6 = 0,
    k7 = 0,
    k8 = 0,
    k9 = 0,
    k10 = 0,
  ): void {
    this.tm[slot] = tm
    this.rev[slot] = tm.revision
    this.ref[slot] = ref
    const base = slot * 11
    const ks = this.keys
    ks[base] = k0
    ks[base + 1] = k1
    ks[base + 2] = k2
    ks[base + 3] = k3
    ks[base + 4] = k4
    ks[base + 5] = k5
    ks[base + 6] = k6
    ks[base + 7] = k7
    ks[base + 8] = k8
    ks[base + 9] = k9
    ks[base + 10] = k10
    this.vals[slot] = value
  }
}

/** 单槽整块数值缓冲缓存：键 = tileMap 身份 + revision；换代时整块填 fill。 */
export class TileBufferMemo<A extends { fill(value: number): unknown }> {
  private tm: TileMap | null = null
  private rev = -1
  private readonly buf: A

  constructor(buf: A) {
    this.buf = buf
  }

  ensure(tm: TileMap, fill: number): A {
    if (this.tm !== tm || this.rev !== tm.revision) {
      this.tm = tm
      this.rev = tm.revision
      this.buf.fill(fill)
    }
    return this.buf
  }
}

/** 单槽地形派生缓存：键 = tileMap 身份 + revision；miss 时调用 build 一次。 */
export class TileValueMemo<V> {
  private tm: TileMap | null = null
  private rev = -1
  private value: V | undefined = undefined

  get(tm: TileMap, build: (tm: TileMap) => V): V {
    if (this.tm !== tm || this.rev !== tm.revision || this.value === undefined) {
      this.value = build(tm)
      this.tm = tm
      this.rev = tm.revision
    }
    return this.value
  }
}

/**
 * 按 tileMap 身份 + revision 整代失效的有界 Map 缓存（用于字符串/大整数键，如路径）。
 * 一代内最多 maxEntries 条；超出时整代清空（纯缓存，重算结果相同）。
 */
export class TileKeyMemo<K, V> {
  private readonly map = new Map<K, V>()
  private tm: TileMap | null = null
  private rev = -1
  private readonly maxEntries: number

  constructor(maxEntries: number) {
    this.maxEntries = maxEntries
  }

  has(tm: TileMap, key: K): boolean {
    this.sync(tm)
    return this.map.has(key)
  }

  get(tm: TileMap, key: K): V | undefined {
    this.sync(tm)
    return this.map.get(key)
  }

  set(tm: TileMap, key: K, value: V): void {
    this.sync(tm)
    if (!this.map.has(key) && this.map.size >= this.maxEntries) this.map.clear()
    this.map.set(key, value)
  }

  private sync(tm: TileMap): void {
    if (this.tm !== tm || this.rev !== tm.revision) {
      this.map.clear()
      this.tm = tm
      this.rev = tm.revision
    }
  }
}
