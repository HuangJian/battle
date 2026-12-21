/**
 * mid-lane.ts — 中路无钢关卡的「守好中路」纯几何（2026-12-21，g14 录像）。
 *
 * 用户口径：
 *   · 中路无钢关卡，player 必须要守好中路；
 *   · 特别是中路砖墙都被击穿后，一旦有中路敌人纵向开火（朝下弹道直达基地）的可能，
 *     player 必须驻扎中路对枪/挡枪。
 *
 * 判定链：
 *   ① `midLaneNoSteel` —— 基地两列（`BASE_POS.col..col+1`）从顶到底基前没有任何钢；
 *      钢不会被击穿，所以这是关卡级性质（classic35 仅 4 关满足）。
 *   ② `midLaneDirectThreat` —— 存在朝下、且 `laneAhead === 'base'` 的敌车（含出生闪烁期）：
 *      中路环墙顶砖已被打穿，这一发纵向炮弹可以直达基地。取最逼近基地的一辆。
 *   ③ `midLaneGuardCell` —— 在基地两列（col=BASE_POS.col 的 2×2 足迹）上、敌车与基地
 *      之间找一格可站位置：优先能向上打中它（对枪），否则退化为能压住纵向弹道（挡枪）；
 *      取可走步数最少（最快到位）的一格。
 *
 * 纯查询、只读 World、零 RNG、热路径不构造数组/对象。
 */
import { BASE_POS } from '../../../constants'
import type { World } from '../../../game/World'
import type { Tank } from '../../../types'
import type { Cell } from '../../../utils/grid-search'
import { isPassable } from '../../../utils/grid-search'
import { walkDistField } from '../core/distance-field'
import { cellCanHit } from '../core/goal-geom'
import { centerCell, tankCell } from '../core/grid'
import { laneAhead } from '../core/seal'

/** 中路（基地两列 12/13）从顶到基地行之前是否完全没有钢墙。 */
export function midLaneNoSteel(world: World): boolean {
  const grid = world.tileMap.grid
  const c0 = BASE_POS.col
  const c1 = BASE_POS.col + 1
  for (let r = 0; r < BASE_POS.row; r++) {
    const row = grid[r]!
    if (row[c0] === 'steel' || row[c1] === 'steel') return false
  }
  return true
}

/**
 * 当前中路纵向直击基地的敌车（含出生闪烁期：出生朝下同样按落位后的弹道判）。
 * 只认「朝下 + 当前弹道直达基地」（`laneAhead === 'base'`，即环墙顶砖已被击穿）；
 * 多辆时取中心行最大（最逼近基地）的一辆，同取 id 小者保持确定性。
 */
export function midLaneDirectThreat(world: World): Tank | null {
  if (!midLaneNoSteel(world)) return null
  let best: Tank | null = null
  let bestRow = -1
  const tanks = world.allTanks
  for (let i = 0; i < tanks.length; i++) {
    const t = tanks[i]!
    if (!t.alive || t.allegiance !== 'enemy') continue
    if (t.dir !== 'down') continue
    if (laneAhead(world, t) !== 'base') continue
    const r = centerCell(t).row
    if (best === null || r > bestRow || (r === bestRow && t.id < best.id)) {
      best = t
      bestRow = r
    }
  }
  return best
}

/** 玩家 2×2 足迹（左上格 col,row）是否位于中路（col = 基地左列，覆盖两列 12/13）。 */
export const MID_LANE_COL = BASE_POS.col

/**
 * 中路守位格（左上角格）：col 固定为 `BASE_POS.col`（足迹正好盖住基地两列 12/13），
 * 行在敌车足迹下方（`row >= enemyRow + 2`）与基地环墙上方（`row <= BASE_POS.row - 2`）
 * 之间；必须可站且从玩家出发可走。优先 `cellCanHit`（能向上对枪），没有能打中的格时
 * 退化为同列任意可站格（车身压住纵向弹道挡枪）。步数最少优先，平局取更靠近基地的行。
 * 不适用 / 无解返回 null。
 */
export function midLaneGuardCell(
  world: World,
  player: Tank,
  threat: Tank | null = midLaneDirectThreat(world),
): Cell | null {
  if (!player.alive || !threat || !threat.alive || threat.allegiance !== 'enemy') return null
  if (!midLaneNoSteel(world)) return null
  if (threat.dir !== 'down' || laneAhead(world, threat) !== 'base') return null
  const er = tankCell(threat).row
  const minRow = er + 2
  const maxRow = BASE_POS.row - 2
  if (minRow > maxRow) return null
  const walk = walkDistField(world.tileMap, tankCell(player), 30)
  const col = MID_LANE_COL
  let best: Cell | null = null
  let bestWalk = Infinity
  let seal: Cell | null = null
  let sealWalk = Infinity
  for (let row = minRow; row <= maxRow; row++) {
    const d = walk[row * 25 + col]!
    if (d < 0) continue
    if (!isPassable(world.tileMap, col, row, false)) continue
    if (cellCanHit(world, player, col, row, threat)) {
      if (d < bestWalk || (d === bestWalk && row > (best?.row ?? -1))) {
        bestWalk = d
        best = { col, row }
      }
    }
    if (d < sealWalk || (d === sealWalk && row > (seal?.row ?? -1))) {
      sealWalk = d
      seal = { col, row }
    }
  }
  return best ?? seal
}
