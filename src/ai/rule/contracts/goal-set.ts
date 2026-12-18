/**
 * goal-set.ts — Spatial Goal-Set Policy 的共享契约（P0/P1/P3 共用）。
 *
 * 只放纯函数/常量：GoalToken 形状、canonical 排序、matchKey 打包、25×25 合法顶点。
 * 不读 World、不分配热路径对象；运行时执行器与训练期 extractor 必须引用同一份。
 */
export const GOAL_SLOTS = 4

export const GOAL_TYPE = {
  NONE: 0,
  DEFEND: 1,
  /** P0 旧 5 类标签仍用它；P1d/P2 的实际攻击目标用 SHOOT/HUNT 分开。 */
  ATTACK: 2,
  PICKUP: 3,
  CARVE: 4,
  NAVIGATE: 5,
  HOLD: 6,
  /** 2026-12-08：执行器与 P1d 模型输出对齐，SHOOT/HUNT 不再合成 ATTACK。 */
  SHOOT: 7,
  HUNT: 8,
} as const

export type GoalType = (typeof GOAL_TYPE)[keyof typeof GOAL_TYPE]

export const GOAL_TARGET_KIND = {
  NONE: 0,
  CELL: 1,
  ENTITY: 2,
} as const

export type GoalTargetKind = (typeof GOAL_TARGET_KIND)[keyof typeof GOAL_TARGET_KIND]

/** 一个并发目标；priority/horizon 在 P1 不学，P3 若要学需先给可观测代理。 */
export interface GoalToken {
  type: GoalType
  targetKind: GoalTargetKind
  /** 空间目标：25×25 合法顶点索引 0..624；无效为 -1。 */
  cell: number
  /** 实体目标：obs entity slot（SHOOT/HUNT 用 1..4；PICKUP 只用 cell）。 */
  slot: number
  /** A1：tier(3b) | bonus(1b) | cell26(10b) 的重锚键。 */
  matchKey: number
  valid: boolean
}

export const GOAL_TYPE_NAMES = [
  'NONE',
  'DEFEND',
  'ATTACK',
  'PICKUP',
  'CARVE',
  'NAVIGATE',
  'HOLD',
  'SHOOT',
  'HUNT',
] as const

/**
 * canonical 排序：DEFEND > PICKUP > SHOOT > HUNT > ATTACK(legacy) > CARVE > NAVIGATE > HOLD > NONE。
 * SHOOT 在 HUNT 前：能立刻开火优先于追着打。ATTACK 只为 P0 旧标签保留，P2/P3 不再产出。
 * 唯一事实源（D3）：`CANONICAL_ORDER` 与 `CANONICAL_RANK` 都由下表派生，其余文件只重导出。
 */
export const CANONICAL_ORDER: readonly number[] = [
  GOAL_TYPE.DEFEND,
  GOAL_TYPE.PICKUP,
  GOAL_TYPE.SHOOT,
  GOAL_TYPE.HUNT,
  GOAL_TYPE.ATTACK,
  GOAL_TYPE.CARVE,
  GOAL_TYPE.NAVIGATE,
  GOAL_TYPE.HOLD,
]

const CANONICAL_RANK: readonly number[] = (() => {
  const r: number[] = Array.from({ length: GOAL_TYPE.HUNT + 1 }, () => CANONICAL_ORDER.length)
  for (let i = 0; i < CANONICAL_ORDER.length; i++) r[CANONICAL_ORDER[i]!] = i
  return r
})()

export function canonicalRank(type: number): number {
  return CANONICAL_RANK[type] ?? 6
}

/** 稳定比较：canonical type 优先，valid 优先，再按 cell/slot。 */
export function compareGoalTokens(a: GoalToken, b: GoalToken): number {
  const r = canonicalRank(a.type) - canonicalRank(b.type)
  if (r !== 0) return r
  if (a.valid !== b.valid) return a.valid ? -1 : 1
  if (a.cell !== b.cell) return a.cell - b.cell
  return a.slot - b.slot
}

/** 合法坦克顶点：2×2 车身左上角只能落在 25×25（row/col 0..24）。 */
export function legalVertexIndex(col: number, row: number): number {
  if (col < 0 || col >= 25 || row < 0 || row >= 25) return -1
  return row * 25 + col
}

export function legalVertexCell(index: number): { col: number; row: number } {
  if (index < 0 || index >= 625) return { col: -1, row: -1 }
  return { col: index % 25, row: Math.floor(index / 25) }
}

/** 敌人 tier 的 3bit 编码（与 `tools/nn/export-goal-labels.ts` 的 TIER 表同源）。 */
export const ENEMY_TIER: Record<string, number> = {
  none: 0,
  rookie: 1,
  soldier: 2,
  veteran: 3,
  commander: 4,
}

export function tierBits(level: string | undefined): number {
  return ENEMY_TIER[level ?? 'none'] ?? 0
}

/**
 * A1 的**共享打包口**：标签 extractor 与执行器必须用同一套 tier/bonus/cell 语义。
 * `col/row` 传**中心格**（与标签侧 `cellOf(x,y,w,h)` 同口径），不是左上角。
 */
export function matchKeyOf(
  level: string | undefined,
  bonus: boolean,
  col: number,
  row: number,
): number {
  return packMatchKey(tierBits(level), bonus, row * 26 + col)
}

/** A1 matchKey：tier 3b | bonus 1b | cell26 10b（cell26 = row*26+col, 0..675）。 */
export function packMatchKey(tier: number, bonus: boolean, cell26: number): number {
  const t = Math.max(0, Math.min(7, tier | 0))
  const b = bonus ? 1 : 0
  const c = Math.max(0, Math.min(1023, cell26 | 0))
  return (t & 7) | (b << 3) | (c << 4)
}

export function unpackMatchKey(key: number): {
  tier: number
  bonus: boolean
  cell26: number
} {
  const k = key | 0
  return { tier: k & 7, bonus: ((k >> 3) & 1) === 1, cell26: (k >> 4) & 0x3ff }
}

/** obs v7 的敌槽固定为 1..4；base=0，powerup=13..16。 */
export function isEnemySlot(slot: number): boolean {
  return slot >= 1 && slot <= 4
}

export function isPowerUpSlot(slot: number): boolean {
  return slot >= 13 && slot <= 16
}
