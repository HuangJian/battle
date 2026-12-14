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

/**
 * 「战斗转化」类道具（价值优先拾取用，2026-12-14）：炸弹直接清场、EMP / 冻结创造安全输出窗口。
 * 依据（末 500 拍 x202，同窗）：人类拾取 bomb 37 / emp 24 / freeze 21，规则 20 / 16 / 12；
 * 人类同窗 18.7% 的击杀（78/417）是炸弹这类**非子弹击杀**，而规则拾取箱子优先看「最近」，
 * 近处有星/地雷时远处的炸弹不会被选中。
 */
export const HIGH_VALUE_PICKUPS: ReadonlySet<string> = new Set(['bomb', 'emp', 'freeze'])

/**
 * 基地**受威胁**时的高价值集（用户口径 2026-12-14）：`fence` 也按高价值计分——它直接给基地
 * 加墙，基地受压时的价值与炸弹/EMP/冻结同级。基地安静时不加：不值得为一道墙离开守位。
 */
export const HIGH_VALUE_PICKUPS_ALERT: ReadonlySet<string> = new Set([
  'bomb',
  'emp',
  'freeze',
  'fence',
])

/** 价值优先拾取的参数（`bestPickup`）。 */
export interface PickupChoice {
  /** 近半径：任何道具 ≤ 它都可选。 */
  near: number
  /** 顺路宽半径：只有「去目标路上」且绕路 ≤ `maxDetour` 才可选。 */
  far: number
  dest: { col: number; row: number }
  maxDetour: number
  /** 高价值道具的「距离折扣」（格）：score = d − valueBonus。 */
  valueBonus: number
  /** 高价值道具的独立放宽半径（基地安静时 = `far`）。 */
  highRadius: number
  /** 计为高价值的类型：基地安静 = `HIGH_VALUE_PICKUPS`；基地受威胁 = `HIGH_VALUE_PICKUPS_ALERT`。 */
  highTypes: ReadonlySet<string>
}

/**
 * 价值优先的拾取选择（A/B `pickupValueBonus`，缺省关）：在「近半径 / 高价值放宽半径 /
 * 去目标路上」三类候选里取 `d − 高价值加成` 最小者（平局取更近、再取小 id）。
 * 与 `nearestPickup` 的差别只有一个：`highTypes` 里的距离被折算掉 `valueBonus` 格，
 * 所以「近处一颗星 vs 6 格外一个炸弹」会去拿炸弹（人类 2026-12-13 口径：从 4 格外的
 * 目标身边转身拿道具）。
 *
 * 半径/绕路语义与 `nearestPickupOnWay` 一致：`maxDetour <= 0` = **不捡顺路道具**（严格在最短
 * 路径上的也不捡），否则两者对 `pickupDetour: 0` 的解释会漂移。纯只读、零 RNG。
 */
export function bestPickup(world: World, player: Tank, o: PickupChoice): PickupTarget | null {
  // 全关（`pickupRadius: 0`）时不再有任何候选：防御性早退，调用方门之外的第二道保险。
  if (o.near <= 0 && o.highRadius <= 0 && o.far <= 0) return null
  const pc = centerCell(player)
  const direct = Math.abs(o.dest.col - pc.col) + Math.abs(o.dest.row - pc.row)
  let best: PickupTarget | null = null
  let bestScore = Infinity
  let bestD = Infinity
  let bestId = Infinity
  let bestHigh = false
  for (let i = 0; i < world.powerUps.length; i++) {
    const pu = world.powerUps[i]!
    if (!pu.alive) continue
    const col = Math.floor((pu.x + pu.w / 2) / CELL)
    const row = Math.floor((pu.y + pu.h / 2) / CELL)
    const d = Math.abs(col - pc.col) + Math.abs(row - pc.row)
    const high = o.highTypes.has(pu.type)
    let ok = d <= o.near || (high && d <= o.highRadius)
    if (!ok && o.maxDetour > 0 && o.far > o.near) {
      const rest = Math.abs(o.dest.col - col) + Math.abs(o.dest.row - row)
      ok = d <= o.far && d + rest - direct <= o.maxDetour
    }
    if (!ok) continue
    const score = d - (high ? o.valueBonus : 0)
    // 平局：高价值优先（同样的路程先拿炸弹）→ 更近 → 小 id。
    const better =
      score < bestScore ||
      (score === bestScore &&
        (high !== bestHigh ? high : d < bestD || (d === bestD && pu.id < bestId)))
    if (!better) continue
    const v = vertexForCell(world, col, row)
    if (v < 0) continue
    bestScore = score
    bestD = d
    bestId = pu.id
    bestHigh = high
    best = { cell: v, type: pu.type, d }
  }
  return best
}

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
