/**
 * goals/goal-identity.ts — 目标实体身份匹配与槽位解析（plan P2，自 pathing.ts 迁入）。
 *
 * 纯函数、只读 World；`pathing.ts` 保留兼容重导出。
 */
import type { World } from '../../../game/World'
import type { Tank } from '../../../types'
import type { Cell } from '../../../utils/pathfind'
import { N } from '../contracts/tuning'
import { A1_DRIFT_AGE_MAX, A1_DRIFT_MAX, A1_DRIFT_TICKS_PER_CELL } from '../contracts/tuning'
import { centerCell, enemiesByDistance, tankCell } from '../core/grid'
import { tierBits } from '../contracts/goal-set'
import type { GoalTokenLike } from '../contracts/goal'

/** 按敌槽（1..4，像素距离排序）取敌人；槽越界/无敌人 ⇒ null。 */
export function pickEntityAtSlot(
  world: World,
  slot: number,
  /** 被控制坦克（缺省 `world.player`；P2/守卫各自指向自己）。 */
  player?: Tank | null,
): Tank | null {
  const self = player !== undefined ? player : world.player
  if (!self) return null
  const enemies = enemiesByDistance(world, self)
  if (enemies.length === 0) return null
  const idx = Math.min(enemies.length - 1, Math.max(1, slot) - 1)
  return enemies[idx] ?? null
}

/** 目标 → 格（top-left 口径，与 `utils/pathfind` 的 `Cell` 一致）。 */
export function cellOf(
  world: World,
  g: GoalTokenLike,
  /** 被控制坦克（缺省 `world.player`；P2/守卫各自指向自己）。 */
  player?: Tank | null,
): Cell | null {
  const kind = g.targetKind ?? 1
  if (kind === 1) {
    const cell = g.cell ?? -1
    if (cell < 0 || cell >= N * N) return null
    return { col: cell % N, row: (cell / N) | 0 }
  }
  const pick = pickEntityAtSlot(world, g.slot ?? 1, player)
  return pick ? tankCell(pick) : null
}

/**
 * A1 身份匹配：存活敌人里 tier/bonus 与 `key` 相等、中心格离 `from` 曼哈顿 ≤ `maxDrift`，
 * 取最近者（平局取小 id）。零 RNG、每拍一次线性扫描（≤ 敌人上限）。
 */
export function matchEntity(
  world: World,
  key: { tier: number; bonus: boolean; cell26: number },
  from: Cell,
  maxDrift: number,
  spawnId?: number,
): Tank | null {
  let best: Tank | null = null
  let bestDist = Infinity
  const tanks = world.allTanks
  for (let i = 0; i < tanks.length; i++) {
    const t = tanks[i]!
    if (!t.alive || t.allegiance !== 'enemy') continue
    if (t.spawnTimer > 0 && t.id !== spawnId) continue
    if (tierBits(t.aiState?.level) !== key.tier || !!t.bonus !== key.bonus) continue
    const c = centerCell(t)
    const d = Math.abs(c.col - from.col) + Math.abs(c.row - from.row)
    if (d > maxDrift) continue
    if (d < bestDist || (d === bestDist && best !== null && t.id < best.id)) {
      best = t
      bestDist = d
    }
  }
  return best
}

/**
 * HUNT 宽松匹配（A/B）：matchKey 身份失配时退化成「离参考格最近的存活敌车」（忽略 tier/bonus）。
 */
export function nearestEnemy(
  world: World,
  from: Cell,
  allowedIds?: ReadonlySet<number>,
): Tank | null {
  let best: Tank | null = null
  let bestDist = Infinity
  for (const t of world.allTanks) {
    if (!t.alive || t.allegiance !== 'enemy') continue
    if (allowedIds && !allowedIds.has(t.id)) continue
    const c = centerCell(t)
    const d = Math.abs(c.col - from.col) + Math.abs(c.row - from.row)
    if (d < bestDist || (d === bestDist && best !== null && t.id < best.id)) {
      best = t
      bestDist = d
    }
  }
  return best
}

/** A1 漂移预算（格）：基准 `A1_DRIFT_MAX` + 距上次确认的拍数 / `A1_DRIFT_TICKS_PER_CELL`。 */
export function driftBudget(frame: number, goalsFrame: number, lastMatchFrame: number): number {
  const anchor = lastMatchFrame >= 0 ? lastMatchFrame : goalsFrame
  const age = Math.max(0, frame - anchor)
  return Math.min(A1_DRIFT_AGE_MAX, A1_DRIFT_MAX + Math.floor(age / A1_DRIFT_TICKS_PER_CELL))
}
