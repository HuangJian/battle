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
import { BASE_POS, BULLET, CELL, GRID } from '../../../constants'
import type { World } from '../../../game/World'
import type { Tank } from '../../../types'
import type { Cell } from '../../../utils/grid-search'
import { isPassable } from '../../../utils/grid-search'
import { walkDistField } from '../core/distance-field'
import { cellCanHit } from '../core/goal-geom'
import { centerCell, centerCol, tankCell } from '../core/grid'
import { isRingCell, laneAhead } from '../core/seal'
import { shotSpawnAtX, shotSpawnAtY } from '../core/shot-model'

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

/**
 * 中路（基地两列）从北至环墙顶之前已完全无砖/钢 = 中路被凿穿（环墙顶砖可仍在）。
 * 中路无钢关的关卡性质 + 纵向走廊已打开，此时中路敌车随时可下压直击基地，
 * 玩家必须据守中路、不得被低价值道具拉去边路（hard-s08 问题3）。
 */
export function midLaneBreached(world: World): boolean {
  if (!midLaneNoSteel(world)) return false
  const grid = world.tileMap.grid
  for (let r = 8; r < BASE_POS.row - 2; r++) {
    const row = grid[r]!
    for (let c = BASE_POS.col; c <= BASE_POS.col + 1; c++) {
      const t = row[c]!
      if (t === 'brick' || t === 'steel') return false
    }
  }
  return true
}

/**
 * 用户口径 2026-12-29（hard-s34-base-l2-t67 t1968）：中路无钢关 + 中路非环墙砖墙 ≤2 块 +
 * 有敌车在中路（基地两列 12/13）纵向移动 ⇒ 该车 hunt 优先级与 southStrikeThreat 相当。
 * 纯几何、只读 World、零分配：不要求中路已被凿穿（剩余 ≤2 块砖随时可被打穿）。
 */
export function midLaneWeakThreat(world: World, t: Tank): boolean {
  if (!t.alive || t.allegiance !== 'enemy' || (t.spawnTimer ?? 0) > 0) return false
  if (t.dir !== 'up' && t.dir !== 'down') return false
  if (!(t.moving || Math.abs(t.vy) > 0.05 || Math.abs(t.vx) > 0.05)) return false
  const cc = centerCol(t)
  if (cc < BASE_POS.col || cc > BASE_POS.col + 1) return false
  if (tankCell(t).row >= BASE_POS.row - 2) return false
  if (!midLaneNoSteel(world)) return false
  const grid = world.tileMap.grid
  let bricks = 0
  for (let r = 0; r < BASE_POS.row - 1; r++) {
    for (let c = BASE_POS.col; c <= BASE_POS.col + 1; c++) {
      if (isRingCell(c, r)) continue
      if (grid[r]![c]! === 'brick') {
        bricks += 1
        if (bricks > 2) return false
      }
    }
  }
  return true
}

/**
 * 中路被凿穿后位于中路走廊、其朝下炮口弹带覆盖基地两列的敌车（含朝上回头闪烁期）。
 * 取中心行最大（最逼近基地）的一辆，同取 id 小者；无则 null。
 * 与 `directBaseLaneThreat` 的差别：后者要求弹带内至少一列完全裸奔（环墙顶已破），
 * 这里环墙顶砖仍在也认——敌人已压到凿穿的中路，应作为 DEFEND 目标优先处理。
 */
export function midLaneBreachThreat(world: World): Tank | null {
  if (!midLaneBreached(world)) return null
  let best: Tank | null = null
  let bestRow = -1
  const tanks = world.allTanks
  for (let i = 0; i < tanks.length; i++) {
    const t = tanks[i]!
    if (!t.alive || t.allegiance !== 'enemy') continue
    const sx = shotSpawnAtX(t.x, t.w, 'down')
    const c0 = Math.floor(sx / CELL)
    const c1 = Math.floor((sx + BULLET - 1) / CELL)
    // 整条朝下 6px 弹带都落在基地两列内 = 真正占据中路直击位（排除肩部擦边路过车）。
    if (c0 < BASE_POS.col || c1 > BASE_POS.col + 1) continue
    const row = centerCell(t).row
    if (best === null || row > bestRow || (row === bestRow && t.id < best.id)) {
      best = t
      bestRow = row
    }
  }
  return best
}

/** 玩家 2×2 足迹（左上格 col,row）是否位于中路（col = 基地左列，覆盖两列 12/13）。 */
export const MID_LANE_COL = BASE_POS.col

/**
 * 2026-12-25（hard-s08 问题3）：「直击位敌车」位置口径——不随朝向闪烁。
 *
 * 已落地（或出生闪烁中）的敌车位于基地两列纵向走廊，其**朝下炮口 6px 弹带**覆盖基地列，
 * 且弹带内至少有一条基地列从炮口到基地之间**完全没有任何砖/钢**（中路已被凿穿、环墙顶
 * 至少一列已破 ⇒ 下一发/破一块环墙砖即可直达基地）。敌车在直击位上来回转头（down↔up）
 * 时 `laneAhead` 会短暂变 `'none'`，但位置仍是直击位，转向即拆家。
 *
 * 与 `midLaneDirectThreat` 的区别：后者要求当前朝下且 `laneAhead === 'base'`（环墙两列顶砖
 * 都已破、整条弹带无环墙砖，g14 契约）；本函数按位置判，环墙顶破一列（`lane='ring'`）也认。
 * 多辆时取中心行最大（最逼近基地）的一辆，同取 id 小者。
 */
export function directBaseLaneThreat(world: World): Tank | null {
  const tanks = world.allTanks
  const grid = world.tileMap.grid
  let best: Tank | null = null
  let bestRow = -1
  for (let i = 0; i < tanks.length; i++) {
    const t = tanks[i]!
    if (!t.alive || t.allegiance !== 'enemy') continue
    const sx = shotSpawnAtX(t.x, t.w, 'down')
    const sy = shotSpawnAtY(t.y, t.h, 'down')
    const c0 = Math.floor(sx / CELL)
    const c1 = Math.floor((sx + BULLET - 1) / CELL)
    if (c1 < BASE_POS.col || c0 > BASE_POS.col + 1) continue
    const r0 = Math.floor(sy / CELL)
    if (r0 >= BASE_POS.row) continue
    const cLo = Math.max(c0, BASE_POS.col)
    const cHi = Math.min(c1, BASE_POS.col + 1)
    let steelBlocked = false
    let wallBlocked = false
    for (let r = r0; r < BASE_POS.row && !steelBlocked && !wallBlocked; r++) {
      for (let c = cLo; c <= cHi; c++) {
        const tt = grid[r]![c]!
        // 敌方子弹永远打不穿钢（config/combat.ts）；非环墙砖 = 中路尚未凿穿（g14 契约）。
        if (tt === 'steel') {
          steelBlocked = true
          break
        }
        if (tt === 'brick' && !isRingCell(c, r)) {
          wallBlocked = true
          break
        }
      }
    }
    if (steelBlocked || wallBlocked) continue
    // 弹带覆盖的基地列中至少一列完全裸奔（无任何砖/钢，环墙顶已破）才算直击位；
    // 两列环墙顶都完好（每列都有环墙砖）不算（g14：砖墙未击穿不触发）。
    let nakedColumn = false
    for (let c = cLo; c <= cHi; c++) {
      let colBlocked = false
      for (let r = r0; r < BASE_POS.row; r++) {
        const tt = grid[r]![c]!
        if (tt === 'brick' || tt === 'steel') {
          colBlocked = true
          break
        }
      }
      if (!colBlocked) {
        nakedColumn = true
        break
      }
    }
    if (!nakedColumn) continue
    const row = centerCell(t).row
    if (best === null || row > bestRow || (row === bestRow && t.id < best.id)) {
      best = t
      bestRow = row
    }
  }
  return best
}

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
  return baseColumnGuardCell(world, player, threat)
}

/**
 * `directBaseLaneThreat` 对应的守位格：与 `midLaneGuardCell` 同一选格（基地两列纵带、
 * 敌车与基地之间、优先能对枪命中，其次车身挡枪），但不要求 `midLaneNoSteel` / 当前朝下 /
 * `laneAhead === 'base'`——只要敌车占据已凿穿的直击位，就必须挡在它与基地之间。
 */
export function directLaneGuardCell(world: World, player: Tank, threat: Tank): Cell | null {
  if (!player.alive || !threat.alive || threat.allegiance !== 'enemy') return null
  return baseColumnGuardCell(world, player, threat)
}

/** 基地两列纵带守位格共用扫描（`midLaneGuardCell` / `directLaneGuardCell`）。 */
function baseColumnGuardCell(world: World, player: Tank, threat: Tank): Cell | null {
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

// ------------------------------------------------------------------ 2026-12-22 s34（Battlement）
// 用户口径：
//   ① 中路无钢图、没有 DEFEND / PICKUP 目标时，玩家应驻守中路附近（SHOOT/HUNT），
//      防止敌车凿穿中路；
//   ② 中路无钢图 hunt 下半区两侧敌人时，路线必须走下半区（无现成通路就凿砖开路），
//      这样击杀后能及时回防中路。

/** 下半区起始中心行（与 goal-pickup.ts::LOWER_HALF_ROW / freeze-goals 同口径）。 */
export const LOWER_HALF_HUNT_ROW = Math.ceil(GRID / 2)

/** 中路驻守候选足迹的左右肩：top-left col ∈ [BASE_POS.col-1, BASE_POS.col+1]。 */
export const MID_LANE_POST_COL_MIN = BASE_POS.col - 1
export const MID_LANE_POST_COL_MAX = BASE_POS.col + 1

/** 视作「已进入/逼近中路」的敌车中心列区间（中路 12/13 加左右各 1 格肩）。 */
const MID_LANE_ENEMY_COL_MIN = BASE_POS.col - 1
const MID_LANE_ENEMY_COL_MAX = BASE_POS.col + 2

/**
 * 默认中路驻守点要求正上方至少有这么多格可开火的空间（防「站在砖墙下发呆」）：
 * Steel Web 初始中路被砖封死、最长仅 1 格（不构成中路射击走廊），应交给普通 hunt/凿砖。
 */
const MID_LANE_POST_MIN_OPEN = 3

/**
 * 全图至少要有这么多砖才视为「可凿墙的中路地图」：没有任何砖的空场（通用单元测试
 * arena）不会发生「敌车凿穿中路」，也不该把 HUNT 站位强行锚到中路。
 */
const MID_LANE_POST_MIN_MAP_BRICKS = 4

/**
 * 中路无钢且地图上确有可凿砖墙（与 `midLanePostCell` 同门槛）：
 * 空场（通用单测 arena）不发生「敌车凿穿中路」，不应触发中路专属的上半区回防接管。
 */
export function midLanePostMapEligible(world: World): boolean {
  if (!midLaneNoSteel(world)) return false
  const grid0 = world.tileMap.grid
  let mapBricks = 0
  for (let r = 0; r < GRID; r++) {
    const row = grid0[r]!
    for (let c = 0; c < GRID; c++) {
      if (row[c] === 'brick') {
        mapBricks += 1
        if (mapBricks >= MID_LANE_POST_MIN_MAP_BRICKS) return true
      }
    }
  }
  return false
}

/** 会挡子弹的地形（水不挡弹，树/冰/空可通过）。 */
function bulletBlocker(t: string): boolean {
  return t === 'brick' || t === 'steel' || t === 'base'
}

/**
 * 当前最逼近基地的中路敌车（中心列在 MID_LANE_ENEMY_COL_MIN..MAX），
 * 取中心行最大者；同 row 取 id 小者保持确定性。不要求已朝下/已打穿环墙——
 * 这是「守住中路」的前置预警，不是 g14 那种已经直击基地的救火。
 */
export function midLaneApproachThreat(world: World): Tank | null {
  if (!midLaneNoSteel(world)) return null
  let best: Tank | null = null
  let bestRow = -1
  const tanks = world.allTanks
  for (let i = 0; i < tanks.length; i++) {
    const t = tanks[i]!
    if (!t.alive || t.allegiance !== 'enemy') continue
    const c = centerCell(t)
    if (c.col < MID_LANE_ENEMY_COL_MIN || c.col > MID_LANE_ENEMY_COL_MAX) continue
    if (best === null || c.row > bestRow || (c.row === bestRow && t.id < best.id)) {
      best = t
      bestRow = c.row
    }
  }
  return best
}

/** 候选格（足迹左上角）沿正上方两列还有多少格弹道是空的（砖/钢/基地挡弹）。 */
function upwardOpenRows(world: World, col: number, row: number): number {
  const grid = world.tileMap.grid
  let n = 0
  for (let r = row - 1; r >= 0; r--) {
    const rowTiles = grid[r]!
    if (bulletBlocker(rowTiles[col]!) || bulletBlocker(rowTiles[col + 1]!)) break
    n += 1
  }
  return n
}

/** 威胁拦截候选比较：先比可走步数（小），再比更靠下（贴基地侧），再比列小。 */
function betterGuardCell(
  d: number,
  row: number,
  col: number,
  cur: Cell | null,
  curWalk: number,
): boolean {
  if (cur === null) return true
  if (d !== curWalk) return d < curWalk
  if (row !== cur.row) return row > cur.row
  return col < cur.col
}

/**
 * 中路驻守格（top-left 足迹格）：中路无钢图上「驻守中路」的通用站位。
 *
 * 1. 若存在逼近中路的敌车（midLaneApproachThreat）：在中路两列附近的候选格里
 *    找「能打到它、且尽量位于它与基地之间」的格，取从玩家出发可走步数最少者；
 * 2. 否则取「正上方弹道最空」的候选格（同类取更近玩家者），即中路可拦截段的最下沿——
 *    敌车沿中路下来时第一发就能打到，且离基地/回防侧更近。
 *
 * 只读 World、走格用既有 walkDistField（不穿砖）；无解返回 null。
 */
export function midLanePostCell(world: World, player: Tank): Cell | null {
  if (!player.alive || !midLanePostMapEligible(world)) return null
  const walk = walkDistField(world.tileMap, tankCell(player), 60)
  const maxRow = BASE_POS.row - 2
  let maxOpen = 0
  for (let col = MID_LANE_POST_COL_MIN; col <= MID_LANE_POST_COL_MAX; col++) {
    for (let row = 0; row <= maxRow; row++) {
      if (!isPassable(world.tileMap, col, row, false)) continue
      if (walk[row * 25 + col]! < 0) continue
      const open = upwardOpenRows(world, col, row)
      if (open > maxOpen) maxOpen = open
    }
  }
  if (maxOpen < MID_LANE_POST_MIN_OPEN) return null
  const threat = midLaneApproachThreat(world)
  if (threat) {
    const tr = tankCell(threat).row
    const minRow = tr + 2
    const maxRow = BASE_POS.row - 2
    let best: Cell | null = null
    let bestWalk = Infinity
    let front: Cell | null = null
    let frontWalk = Infinity
    for (let col = MID_LANE_POST_COL_MIN; col <= MID_LANE_POST_COL_MAX; col++) {
      for (let row = 0; row <= maxRow; row++) {
        if (!isPassable(world.tileMap, col, row, false)) continue
        const d = walk[row * 25 + col]!
        if (d < 0) continue
        if (!cellCanHit(world, player, col, row, threat)) continue
        if (row >= minRow && row <= maxRow && betterGuardCell(d, row, col, best, bestWalk)) {
          bestWalk = d
          best = { col, row }
        }
        if (betterGuardCell(d, row, col, front, frontWalk)) {
          frontWalk = d
          front = { col, row }
        }
      }
    }
    if (best) return best
    if (front) return front
  }
  // 默认驻守点：正上方弹道最空；同分取更近玩家、再取更靠下（贴拦截段下沿）、中列优先。
  let post: Cell | null = null
  let postOpen = -1
  let postWalk = Infinity
  let postCenter = 0
  for (let col = MID_LANE_POST_COL_MIN; col <= MID_LANE_POST_COL_MAX; col++) {
    for (let row = 0; row <= maxRow; row++) {
      if (!isPassable(world.tileMap, col, row, false)) continue
      const d = walk[row * 25 + col]!
      if (d < 0) continue
      const open = upwardOpenRows(world, col, row)
      const center = col === BASE_POS.col ? 1 : 0
      let better: boolean
      if (post === null) better = true
      else if (open !== postOpen) better = open > postOpen
      else if (d !== postWalk) better = d < postWalk
      else if (center !== postCenter) better = center > postCenter
      else if (row !== post.row) better = row > post.row
      else better = col < post.col
      if (better) {
        post = { col, row }
        postOpen = open
        postWalk = d
        postCenter = center
      }
    }
  }
  return post
}

/** 敌车是否位于下半区（中心行 ≥ LOWER_HALF_HUNT_ROW）。 */
export function inLowerHalf(t: Tank): boolean {
  return centerCell(t).row >= LOWER_HALF_HUNT_ROW
}

/** 中路无钢图且目标在下半区（供导航层切换「下半区寻路/凿墙」口径）。 */
export function midLaneLowerHalfHunt(world: World, target: Tank | null | undefined): boolean {
  if (!target || !target.alive || target.allegiance !== 'enemy') return false
  return midLaneNoSteel(world) && inLowerHalf(target)
}
