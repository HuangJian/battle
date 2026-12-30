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
import { isProtectedBrickCell } from '../core/breakable'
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
 * 用户口径 2026-12-29（hard-s08 base 回放三问题）：
 * 中路无钢关，且**基地两列在环墙上方各自最多只剩 1 层非环墙砖**（每列计数；
 * 全打通 = 0 层也满足）⇒ 中路走廊「即将被凿穿 / 已凿穿」，任何沿中路纵向移动的敌车
 * 随时可能形成直击基地弹道，应作为 defend&hunt 目标优先处理。
 *
 * 与既有 `midLaneBreached`（只认全打通、按总砖数）和 `midLaneWeakThreat`（总砖数 ≤2）
 * 的差别：本函数按**每列层数**判定，覆盖「只剩一层砖」的临凿穿形态（问题 1），
 * 也覆盖全打通形态（问题 3）。纯查询、只读 World、零 RNG、热路径不构造数组/对象。
 */
export function midLaneNarrowBreach(world: World): boolean {
  if (!midLaneNoSteel(world)) return false
  const grid = world.tileMap.grid
  for (let c = BASE_POS.col; c <= BASE_POS.col + 1; c++) {
    let bricks = 0
    for (let r = 0; r < BASE_POS.row; r++) {
      if (isRingCell(c, r)) continue
      if (grid[r]![c]! === 'brick') {
        bricks += 1
        if (bricks > 1) return false
      }
    }
  }
  return true
}

/**
 * 中路「临凿穿/已凿穿」纵向移动敌车：无钢关 + 每列 ≤1 层非环墙砖 + 敌车沿上下方向移动
 * 且在基地两列纵向走廊、尚未压到基地行。用于目标层把它设为 defend&hunt，以及站位层
 * 在敌车转头朝上（back 朝基地）时也继续据守中路（问题 3）。
 */
export function midLaneImminentThreat(world: World, t: Tank): boolean {
  if (!t.alive || t.allegiance !== 'enemy' || (t.spawnTimer ?? 0) > 0) return false
  if (t.dir !== 'up' && t.dir !== 'down') return false
  if (!(t.moving || Math.abs(t.vy) > 0.05 || Math.abs(t.vx) > 0.05)) return false
  const cc = centerCol(t)
  if (cc < BASE_POS.col || cc > BASE_POS.col + 1) return false
  if (tankCell(t).row >= BASE_POS.row - 2) return false
  return midLaneNarrowBreach(world)
}

/**
 * 当前最该守的「临凿穿/已凿穿」中路纵向威胁：取中心行最大（最逼近基地）的一辆，
 * 同行取 id 小者保持确定性。供站位层在三个几何 threat 查询（直击/直击位/已凿穿）
 * 全部返回 null 的临凿穿形态（问题 1）下仍能进入 mid-lane-guard。
 */
export function midLaneImminentPick(world: World): Tank | null {
  if (!midLaneNarrowBreach(world)) return null
  let best: Tank | null = null
  let bestRow = -1
  const tanks = world.allTanks
  for (let i = 0; i < tanks.length; i++) {
    const t = tanks[i]!
    if (!midLaneImminentThreat(world, t)) continue
    const row = tankCell(t).row
    if (best === null || row > bestRow || (row === bestRow && t.id < best.id)) {
      best = t
      bestRow = row
    }
  }
  return best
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
 * 下方无可达格时（河流封死）：先在与敌车**同一行**找横向破墙火线站位（尽快击杀），
 * 找不到才回退敌车上方 row≤er-2（限 walk≤16）。不适用 / 无解返回 null。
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
 * 下方无可达格时同样先取「与敌车同一行的横向火线」，再回退敌车上方。
 */
export function directLaneGuardCell(world: World, player: Tank, threat: Tank): Cell | null {
  if (!player.alive || !threat.alive || threat.allegiance !== 'enemy') return null
  return baseColumnGuardCell(world, player, threat)
}

/**
 * 回退站位允许的最大步行距离：只有「够得着」的格子才算守位（hard-s08 问题 2
 * 玩家在河北、敌车在河南时约 10~12 步）；跨河/绕全图的远格（20+ 步）不成职守位，
 * 避免把玩家钉在永远走不到的格上（id=182 卡在河西、基地被拆）。
 */
const MID_LANE_FALLBACK_MAX_WALK = 16

/**
 * 从候选站位格 `(col,row)`（玩家 2×2 足迹左上角）沿水平方向打 threat 的「破墙火线」砖数：
 * 弹带（玩家中心 y ±3px，与 `BULLET` 同宽）与威胁车体纵向相交，且从玩家近侧到威胁近侧
 * 的弹带覆盖格只有砖（子弹会一路凿穿）没有钢/基地（不可穿透）；水/树/冰不挡弹。
 * 返回弹带上的砖数；水平打不到、或被钢/基地挡死返回 -1。
 *
 * 用途（用户口径 2026-12-29 hard-s08 问题 2 修正）：下方守位格被河流封死时，先在与
 * 敌车**同一行**找这种横向火线站位尽快击杀，而不是绕到敌车上方。
 */
/**
 * 同行火线允许的最大砖**列数**：常见中路砖墙厚 1–2 格。超过上限说明横线隔着一整片
 * 砖墙（如从地图最西侧隔 6+ 列砖打中路），不是「顺路凿开火线」，选中会把玩家钉在
 * 远离中路的死角（hard-s08 满池 Riverbed 负翻转 id=427：玩家在 col0 隔着 8 列砖不移动）。
 */
const MAX_SIDE_CARVE_BRICK_COLS = 2

function sideFireLineBricks(
  world: World,
  player: Tank,
  col: number,
  row: number,
  threat: Tank,
): number {
  const grid = world.tileMap.grid
  const pcx = col * CELL + player.w / 2
  const pcy = row * CELL + player.h / 2
  const ecx = threat.x + threat.w / 2
  if (pcy + 3 < threat.y || pcy - 3 > threat.y + threat.h) return -1
  const dir = ecx >= pcx ? 1 : -1
  const startX = pcx + dir * (player.w / 2)
  const endX = ecx - dir * (threat.w / 2)
  const rLo = Math.floor((pcy - 3) / CELL)
  const rHi = Math.floor((pcy + 3 - 0.001) / CELL)
  let bricks = 0
  let lastCol = -1
  for (let x = startX; dir > 0 ? x < endX : x > endX; x += dir * 4) {
    const c = Math.floor(x / CELL)
    if (c < 0 || c >= GRID) return -1
    // 4px 采样会在同一列采到多次；按列计数，避免把「同一堵 2 格墙」误算成很多砖。
    if (c === lastCol) continue
    lastCol = c
    let colBrick = false
    for (let r = rLo; r <= rHi; r++) {
      if (r < 0 || r >= GRID) return -1
      const t = grid[r]![c]!
      if (t === 'steel' || t === 'base') return -1
      if (t === 'brick') {
        if (isProtectedBrickCell(world, c, r, player)) return -1
        colBrick = true
      }
    }
    if (colBrick) {
      bricks += 1
      if (bricks > MAX_SIDE_CARVE_BRICK_COLS) return -1
    }
  }
  return bricks
}

/** 守位分支：`below` = 敌车与基地之间的纵带格；`same-row` = 敌车同一行横向火线；`above` = 敌车上方兜底。 */
export type BaseColumnGuardTier = 'below' | 'same-row' | 'above'

export interface BaseColumnGuardPick {
  cell: Cell | null
  tier: BaseColumnGuardTier | null
}

/** 基地两列纵带守位格共用扫描（`midLaneGuardCell` / `directLaneGuardCell`），含分支标记。 */
export function baseColumnGuardPick(world: World, player: Tank, threat: Tank): BaseColumnGuardPick {
  const er = tankCell(threat).row
  const minRow = er + 2
  const maxRow = BASE_POS.row - 2
  const walk = walkDistField(world.tileMap, tankCell(player), 30)
  const col = MID_LANE_COL
  let best: Cell | null = null
  let bestWalk = Infinity
  let seal: Cell | null = null
  let sealWalk = Infinity
  const consider = (row: number): void => {
    const d = walk[row * 25 + col]!
    if (d < 0) return
    if (!isPassable(world.tileMap, col, row, false)) return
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
  if (minRow <= maxRow) {
    for (let row = minRow; row <= maxRow; row++) consider(row)
  }
  if (best ?? seal) return { cell: best ?? seal, tier: 'below' }
  // 下方（敌车与基地一侧）没有可达守位格——典型如河流把玩家与走廊下沿隔开
  // （hard-s08 问题 2：玩家在河北、敌车在河南，向下唯一入口被水封死）。
  //
  // 用户口径 2026-12-29 修正：**先**在敌车同一行找横向火线站位（与敌车同足迹行、
  // 水平弹带打在它车身上、中间只有可凿穿的砖），取最快到位的一格尽快击杀；
  // 同一行无火线时，才退而在敌车上方找站位居高临下打它（row ≤ er-2）。
  const ec = tankCell(threat).col
  // 同行火线通常扫敌车足迹行 er；玩家正好在下一行（er+1）时也把该行纳入候选，
  // 免得玩家在河岸/砖墙边为上移/下移一格反复掉头（敌车 y 过格边界时 er 翻转）。
  const scanRows: number[] = [er]
  let rowBest: Cell | null = null
  let rowBestWalk = Infinity
  let rowBestBricks = Infinity
  for (let ri = 0; ri < scanRows.length; ri++) {
    const r = scanRows[ri]!
    for (let c = 0; c <= GRID - 2; c++) {
      // 2×2 足迹与敌车重叠的格子无法站人（碰撞），直接排除。
      if (c <= ec + 1 && c + 1 >= ec) continue
      if (!isPassable(world.tileMap, c, r, false)) continue
      const d = walk[r * 25 + c]!
      if (d < 0 || d > MID_LANE_FALLBACK_MAX_WALK) continue
      const bricks = sideFireLineBricks(world, player, c, r, threat)
      if (bricks < 0) continue
      const dc = Math.abs(c - ec)
      const bestDc = rowBest === null ? Infinity : Math.abs(rowBest.col - ec)
      if (
        d < rowBestWalk ||
        (d === rowBestWalk && bricks < rowBestBricks) ||
        (d === rowBestWalk && bricks === rowBestBricks && dc < bestDc)
      ) {
        rowBestWalk = d
        rowBestBricks = bricks
        rowBest = { col: c, row: r }
      }
    }
  }
  if (rowBest !== null) return { cell: rowBest, tier: 'same-row' }
  // 同一行也无火线 ⇒ 既有回退：敌车**上方** row ≤ er-2，且限 walk≤16
  // （跨河/绕全图的远格不成职守位，宁可按常规策略在就地打，也不把玩家钉死）。
  const topMax = Math.min(er - 2, maxRow)
  for (let row = 0; row <= topMax; row++) {
    const d = walk[row * 25 + col]!
    if (d >= 0 && d <= MID_LANE_FALLBACK_MAX_WALK) consider(row)
  }
  return { cell: (best as Cell | null) ?? (seal as Cell | null), tier: 'above' }
}

/**
 * 守位滞回：上一拍的 `mid-lane-guard` 目标格在敌车小范围上下抖动时是否仍然成立。
 * 敌车纵向来回过格边界（如 row2↔row3）会让 `baseColumnGuardPick` 每拍在 below
 * （col12 纵带）与 same-row（同行火线）之间跳格；玩家还没走到就被换目标，来回掉头
 * 永远到不了位（hard-s08 满池 Riverbed id=567/1827 类）。
 * 成立条件：格可站、不与敌车足迹重叠、且仍属以下之一：
 *   · below：col=基地列且 row ≥ 敌车足迹行+2（敌车往上走时继续钉在它与基地之间）；
 *   · same-row：仍与敌车车体同横带（≤1 格）、且横带砖≤上限/无钢挡。
 * 不满足则返回 false，由调用方重新拾取。
 */
export function guardCellStillValid(world: World, player: Tank, threat: Tank, cell: Cell): boolean {
  if (!isPassable(world.tileMap, cell.col, cell.row, false)) return false
  const ec = tankCell(threat).col
  const er = tankCell(threat).row
  if (cell.col <= ec + 1 && cell.col + 1 >= ec && cell.row <= er + 1 && cell.row + 1 >= er) {
    return false
  }
  if (cell.col === MID_LANE_COL && cell.row >= er + 2) return true
  const pcy = cell.row * CELL + CELL
  const ecy = threat.y + threat.h / 2
  if (Math.abs(ecy - pcy) > CELL) return false
  return sideFireLineBricks(world, player, cell.col, cell.row, threat) >= 0
}

/** 只取守位格（忽略分支标记）；给不需要知道分支的调用方用。 */
function baseColumnGuardCell(world: World, player: Tank, threat: Tank): Cell | null {
  return baseColumnGuardPick(world, player, threat).cell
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
