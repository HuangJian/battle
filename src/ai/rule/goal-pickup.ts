/**
 * goal-pickup.ts — 顺路拾取（从 `auto-goal.ts` 拆出，2026-12-12）。
 *
 * v9 依据：1019 个非冰冻期掉落里人类拾取 85.9%；掉落→首个 PICKUP 标签的距离 p50=6 / p75=9；
 * 80.7% 的切换发生在 HUNT/SHOOT 标签仍活跃时（人类会从 4 格外的目标身边转身拿道具）。
 * v9.1（用户）：**freeze/bomb/fence 在近处时 PICKUP 先于 DEFEND**（`priority=1`），
 * 近处 = `pickupFirstRadius`（缺省 6 = 人类切换距离 p50）。
 *
 * 纯函数、只读 `World`、零 RNG。
 */
import { CELL } from '../../constants'
import type { World } from '../../game/World'
import type { Tank } from '../../types'
import { vertexForCell } from './freeze'
import { centerCell } from './grid'

/** 近距离时优先于 DEFEND 的道具类型（用户 2026-12-12 口径）。 */
export const PICKUP_FIRST_TYPES: ReadonlySet<string> = new Set(['freeze', 'bomb', 'fence'])

export interface PickupTarget {
  /** 25×25 顶点（`vertexForCell`）。 */
  cell: number
  type: string
  /** 玩家中心格→道具格曼哈顿距离。 */
  d: number
}

/**
 * 最近的可拾取道具：玩家中心格到道具格曼哈顿 ≤ `radius`（平局取小 id）。
 * 只读、零 RNG；道具格必须能站 2×2 车身（`vertexForCell`）。
 */
/**
 * 顺路拾取：半径更大（`radius`），但要求**绕路代价** ≤ `maxDetour`（曼哈顿多走的格数）。
 * 依据（同世界对比，命尽局）：人类有目标标签的拍里 22% 在捡道具，我们的 8 格半径漏掉大半；
 * 直接放大半径（10 格 = 90 胜）会为了道具离开基地，所以只收「去目标路上顺手」的。
 */
export function nearestPickupOnWay(
  world: World,
  player: Tank,
  radius: number,
  dest: { col: number; row: number },
  maxDetour: number,
): PickupTarget | null {
  if (radius <= 0 || maxDetour <= 0) return null
  const pc = centerCell(player)
  const direct = Math.abs(dest.col - pc.col) + Math.abs(dest.row - pc.row)
  let best: PickupTarget | null = null
  let bestD = Infinity
  for (let i = 0; i < world.powerUps.length; i++) {
    const pu = world.powerUps[i]!
    if (!pu.alive) continue
    const col = Math.floor((pu.x + pu.w / 2) / CELL)
    const row = Math.floor((pu.y + pu.h / 2) / CELL)
    const d = Math.abs(col - pc.col) + Math.abs(row - pc.row)
    if (d > radius) continue
    const rest = Math.abs(dest.col - col) + Math.abs(dest.row - row)
    if (d + rest - direct > maxDetour) continue
    if (d < bestD) {
      const v = vertexForCell(world, col, row)
      if (v < 0) continue
      bestD = d
      best = { cell: v, type: pu.type, d }
    }
  }
  return best
}

export function nearestPickup(world: World, player: Tank, radius: number): PickupTarget | null {
  if (radius <= 0) return null
  const pc = centerCell(player)
  let bestId = -1
  let best: PickupTarget | null = null
  let bestD = radius + 1
  for (let i = 0; i < world.powerUps.length; i++) {
    const pu = world.powerUps[i]!
    if (!pu.alive) continue
    const col = Math.floor((pu.x + pu.w / 2) / CELL)
    const row = Math.floor((pu.y + pu.h / 2) / CELL)
    const d = Math.abs(col - pc.col) + Math.abs(row - pc.row)
    if (d > radius) continue
    if (d > bestD) continue
    if (d === bestD && bestId >= 0 && pu.id > bestId) continue
    const v = vertexForCell(world, col, row)
    if (v < 0) continue
    bestD = d
    bestId = pu.id
    best = { cell: v, type: pu.type, d }
  }
  return best
}
