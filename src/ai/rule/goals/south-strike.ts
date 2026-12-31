/**
 * goals/south-strike.ts — 「南下转直击 / 底行直击」威胁规则家族的唯一入口。
 *
 * 原先散落在 `south-lane.ts` 与 `defend-threat.ts` 的直击判据、深南威胁、回防/冲刺/追击
 * 资格与目标查询，统一集中到这里；底层几何判据来自 `predict/south-strike.ts`。
 * 只读 World、纯函数、零 RNG、热路径零分配。
 */
import { BASE_POS, CELL, GRID, TICK_MS, type Direction } from '../../../constants'
import { DIR_VECTORS } from '../../../utils/direction'
import { isPassable } from '../../../utils/grid-search'
import { isBaseRingCell, RING_CELLS } from '../../../utils/base-ring'
import type { World } from '../../../game/World'
import type { TileMap } from '../../../game/TileMap'
import type { Tank } from '../../../types'
import { centerCol, tankGridCol, tankGridRow } from '../core/grid'
import { TileValueMemo } from '../core/memo'
import { shotSpawnAtY } from '../core/shot-model'
import {
  bottomRowLaneThreat,
  downLaneFiringThreat,
  southLanePriorityThreat,
} from '../predict/south-strike'
import { hasOtherDefendThreat } from './defend-threat'

/** 距底行多少格以内触发「南下转直击」提前封路（用户口径 ≤4 格）。 */
export const SOUTH_BOTTOM_WARN_ROWS = 4

/** 距离底行（坦克左上角行到 row=GRID-2 的行数；已在底行/下方为 0）。 */
export function southRowsToBottom(t: Tank): number {
  const r = tankGridRow(t)
  return r >= GRID - 2 ? 0 : GRID - 2 - r
}

/**
 * 「南下转直击 / 底行直击位」的基地威胁（用户口径 2026-12-19 g5）。
 * 南下直射用既有剂量门（`southLanePriorityThreat` 或基地列走廊 ±5/6），避免远在北端的
 * 任意朝下车都触发回防；已在底行的横向直击位直接算威胁。
 */
export function southStrikeThreat(world: World, t: Tank): boolean {
  if (!t.alive || t.allegiance !== 'enemy') return false
  if (tankGridRow(t) < GRID - 2) {
    if (downLaneFiringThreat(world, t)) {
      if (southLanePriorityThreat(world, t)) return true
      const cc = centerCol(t)
      if (cc >= BASE_POS.col - 5 && cc <= BASE_POS.col + 6) return true
      if (southBrickBreachStrike(world, t)) return true
    }
    return southClearDescentStrike(world, t)
  }
  return bottomRowLaneThreat(world.tileMap, t, world.frame)
}

/**
 * 用户口径 2026-12-29（hard-s34-base-l2-t67 t3753）：南下敌车与底行之间仅剩砖墙阻隔，
 * 且按其开火频率/弹速/车速模拟能每块砖都在抵达前打掉（无停顿拆墙抵达底行）⇒ 归为
 * southStrikeThreat 处理。纯几何模拟、只读 World、零分配；不满足（砖太多/钢水基地挡路/
 * 开火太慢）返回 false。
 */
export function southBrickBreachStrike(world: World, t: Tank): boolean {
  if (!t.alive || t.allegiance !== 'enemy') return false
  if (t.dir !== 'down') return false
  const col = tankGridCol(t)
  const row = tankGridRow(t)
  if (row < 0 || row + 1 >= GRID || col < 0 || col + 1 >= GRID) return false
  if (row >= GRID - 2) return false
  // 收窄到已进下半区的南下车（t3753 #444 row15）；上路车提前归 ST 会抢走原目标。
  if (row < 13) return false
  if (!downLaneFiringThreat(world, t)) return false
  const grid = world.tileMap.grid
  let bricks = 0
  for (let r = row + 1; r < GRID; r++) {
    for (let c = col; c <= col + 1; c++) {
      const tile = grid[r]![c]!
      if (tile === 'brick') bricks += 1
      else if (tile === 'steel' || tile === 'water' || tile === 'base') return false
    }
  }
  if (bricks === 0) return false
  const speed = t.speed > 0 ? t.speed : Math.hypot(t.vx, t.vy)
  const bulletSpeed = t.bulletSpeed
  if (!(speed > 0) || !(bulletSpeed > 0)) return false
  const intervalMs =
    t.nextFireInterval > 0 ? t.nextFireInterval : t.fireCooldown > 0 ? t.fireCooldown : 500
  const intervalTicks = intervalMs / TICK_MS
  const lastFire = t.lastFire ?? -1e9
  const remMs = intervalMs - (world.frame * TICK_MS - lastFire)
  const firstTicks = remMs > 0 ? remMs / TICK_MS : 0
  let shotIdx = 0
  for (let r = row + 1; r < GRID; r++) {
    for (let c = col; c <= col + 1; c++) {
      if (grid[r]![c]! !== 'brick') continue
      const arrival = (r * CELL - t.h - t.y) / speed
      if (!(arrival > 0)) return false
      const fireTick = firstTicks + shotIdx * intervalTicks
      if (fireTick >= arrival) return false
      const tankY = Math.min(t.y + speed * fireTick, r * CELL - t.h)
      const muzzleY = shotSpawnAtY(tankY, t.h, 'down')
      const travel = Math.max(0, (r * CELL - muzzleY) / bulletSpeed)
      if (fireTick + travel > arrival) return false
      shotIdx += 1
    }
  }
  return true
}

/**
 * 用户口径 2026-12-27（hard-s34-base-l3-t50 t2517）：补充 `southStrikeThreat` 条件——
 *   ① 敌车南下可顺利抵达底行（沿当前列 2×2 足迹从当前行向下至 row24 全程 isPassable，无砖/钢/水阻挡）；
 *   ② 其底行落点与基地/环墙（保护区列 `BASE_POS.col-1 .. BASE_POS.col+2`，含两侧环墙与基地）之间，
 *      在底行弹丸行 row24 上的墙格（`brick`/`steel`，同 `ringBricksLeft` 墙格口径）数 ≤ 2；
 *   ③ 敌车纵坐标 ≥ 地图高度/2，或敌车纵坐标 ≥ player 纵坐标×2。
 * 背景：旧 `downLaneFiringThreat` 扫底行遇 `'steel'` 即 return false，把底行钢环墙（col11 steel）挡路
 * 判成「不能直射威胁」；但引擎弹丸跨格碰撞（c 从 c0 扫到 c1 遇 steel 不立即 break）能越过 1 格钢环墙
 * 伤到基地，侧翼南下车可沿净列直达底行后连续开炮拆家。
 */
function southClearDescentStrike(world: World, t: Tank): boolean {
  if (t.dir !== 'down') return false
  const p = world.player
  if (!(t.y >= (GRID * CELL) / 2 || (p !== null && p.alive && t.y >= p.y * 2))) return false
  const col = tankGridCol(t)
  if (col < 0 || col + 1 >= GRID) return false
  const laneRow = BASE_POS.row
  const grid = world.tileMap.grid
  let lo = 1
  let hi = 0
  if (col + 1 < BASE_POS.col - 1) {
    lo = col + 2
    hi = BASE_POS.col - 2
  } else if (col > BASE_POS.col + 2) {
    lo = BASE_POS.col + 3
    hi = col - 1
  }
  let walls = 0
  for (let c = lo; c <= hi; c++) {
    const tile = grid[laneRow]![c]!
    if (tile === 'brick' || tile === 'steel') {
      walls++
      if (walls > 2) return false
    }
  }
  const startRow = tankGridRow(t)
  for (let r = startRow + 1; r <= BASE_POS.row; r++) {
    if (!isPassable(world.tileMap, col, r, false)) return false
  }
  return true
}

/**
 * 用户口径 2026-12-21（g5-t2500 0:07）：敌车纵坐标 ≥ 玩家纵坐标 × 2（且位于玩家南侧）。
 */
export function southDoubleBelow(player: Tank, threat: Tank): boolean {
  return (
    player.alive &&
    threat.alive &&
    threat.allegiance === 'enemy' &&
    threat.y > player.y &&
    threat.y >= player.y * 2
  )
}

/**
 * 可从当前位置南下一路直击基地：当前行可横移到 ±2 格内的某列，沿该列 2×2 足迹
 * 无阻挡下到底行，且底行向基地/环墙方向无钢。不要求当前朝向为 down（绕钢横移途中同样成立）。
 */
function downwardStrikeColumn(world: World, t: Tank): boolean {
  const tm = world.tileMap
  const row = tankGridRow(t)
  const col = tankGridCol(t)
  if (row >= BASE_POS.row) return false
  // 只认「向南 / 为绕障碍横向变道」的敌车：朝上、或当前列一路无阻却横移的都不算南下转直击。
  if (t.dir === 'up') return false
  if (t.dir === 'left' || t.dir === 'right') {
    let blockedAhead = false
    // 横移绕障：本列下方有阻挡才视为「南下途中横向绕障」。
    for (let r = row + 1; r <= GRID - 2 && !blockedAhead; r++) {
      if (!isPassable(tm, col, r, false)) blockedAhead = true
    }
    if (!blockedAhead) return false
  }
  for (let dc = -2; dc <= 2; dc++) {
    const c = col + dc
    if (t.dir === 'right' && c < col) continue
    if (t.dir === 'left' && c > col) continue
    if (c < 0 || c + 1 >= GRID) continue
    const lo = Math.min(col, c)
    const hi = Math.max(col, c)
    let ok = true
    for (let cc = lo; cc <= hi; cc++) {
      if (!isPassable(tm, cc, row, false)) {
        ok = false
        break
      }
    }
    if (!ok) continue
    for (let r = row; r <= GRID - 2; r++) {
      if (!isPassable(tm, c, r, false)) {
        ok = false
        break
      }
    }
    if (!ok) continue
    const step = c < BASE_POS.col ? 1 : -1
    for (let x = c + step; x >= 0 && x < GRID; x += step) {
      const tile = tm.get(x, BASE_POS.row)
      if (tile === 'steel') break
      if (tile === 'base' || isBaseRingCell(x, BASE_POS.row)) return true
    }
  }
  return false
}

// ------------------------------------------------------------------ 直击位转弯数
// 用户口径 2026-12-21（g5-t2500 负局）：如果敌车需要 ≥3 次转弯才进入「直击基地/环墙」
// 的位置，就不提升它的 HUNT 优先级（避免玩家从地图上半部为一个远处、暂时被挡的车回防）。
//
// 直击位 = 站在该格并朝某方向可直射基地或环墙（与 defend-threat 的 firing positions 同源）。
// 转弯数 = 沿可通行 2×2 足迹变向的次数；0-1 BFS 只展开 0..2 次转弯，超过即拒绝。
const TURN_DIRS: readonly Direction[] = ['up', 'down', 'left', 'right']
const _turnMaskMemo = new TileValueMemo<Uint8Array>()
/** P8a 登记 scratch：reachFiringWithinTwoTurns 的 0-1 BFS 距离/双端队列，每次调用整块覆写。 */
const turnDist = new Uint8Array(GRID * GRID * 4)
const turnDeque = new Int32Array(GRID * GRID * 4 * 8)

function buildTurnMask(tm: TileMap): Uint8Array {
  const mask = new Uint8Array(GRID * GRID)
  const targets: Array<{ col: number; row: number }> = [
    { col: BASE_POS.col, row: BASE_POS.row },
    { col: BASE_POS.col + 1, row: BASE_POS.row },
    { col: BASE_POS.col, row: BASE_POS.row + 1 },
    { col: BASE_POS.col + 1, row: BASE_POS.row + 1 },
  ]
  for (let i = 0; i < RING_CELLS.length; i++) {
    const c = RING_CELLS[i]!
    const tile = tm.get(c.col, c.row)
    if (tile === 'brick' || tile === 'steel') targets.push(c)
  }
  for (let i = 0; i < targets.length; i++) {
    const target = targets[i]!
    for (let di = 0; di < 4; di++) {
      const v = DIR_VECTORS[TURN_DIRS[di]!]
      let col = target.col + v.dx
      let row = target.row + v.dy
      const faceBit = 1 << (di ^ 1) // opposite direction index: up<->down, left<->right
      while (col >= 0 && col < GRID && row >= 0 && row < GRID) {
        const tile = tm.get(col, row)
        if (tile === 'brick' || tile === 'steel' || tile === 'base') break
        mask[row * GRID + col]! |= faceBit
        col += v.dx
        row += v.dy
      }
    }
  }
  return mask
}

function baseRingFiringMask(tm: TileMap): Uint8Array {
  return _turnMaskMemo.get(tm, buildTurnMask)
}

/** 敌车在 2 次转弯内能否进入并朝向可直击基地/环墙的位置。 */
function reachFiringWithinTwoTurns(world: World, t: Tank): boolean {
  const tm = world.tileMap
  const mask = baseRingFiringMask(tm)
  const sc = tankGridCol(t)
  const sr = tankGridRow(t)
  const sd = TURN_DIRS.indexOf(t.dir)
  if (sc < 0 || sc + 1 >= GRID || sr < 0 || sr + 1 >= GRID || sd < 0) return false
  if (mask[sr * GRID + sc] !== 0) return true
  turnDist.fill(255)
  const start = ((sr * GRID + sc) << 2) | sd
  turnDist[start] = 0
  const half = turnDeque.length >> 1
  let head = half
  let tail = half
  turnDeque[tail++] = start
  while (head < tail) {
    const state = turnDeque[head++]!
    const cost = turnDist[state]!
    if (cost > 2) continue
    const d = state & 3
    const cell = state >> 2
    const c = cell % GRID
    const r = (cell / GRID) | 0
    for (let nd = 0; nd < 4; nd++) {
      const v = DIR_VECTORS[TURN_DIRS[nd]!]
      const nc = c + v.dx
      const nr = r + v.dy
      if (!isPassable(tm, nc, nr, false)) continue
      const w = nd === d ? 0 : 1
      const ncost = cost + w
      if (ncost > 2) continue
      const ncell = nr * GRID + nc
      const ns = (ncell << 2) | nd
      if (ncost >= turnDist[ns]!) continue
      if (mask[ncell] !== 0) return true
      turnDist[ns] = ncost
      if (w === 0) turnDeque[--head] = ns
      else turnDeque[tail++] = ns
    }
  }
  return false
}

/** 「南下转直击」+ 纵坐标 ≥ 玩家两倍（玩家远在北侧）⇒ 立即回防的 HUNT 目标。 */
export function southDeepStrikeThreat(
  world: World,
  player: Tank | null | undefined,
  t: Tank,
): boolean {
  if (!player || !southDoubleBelow(player, t)) return false
  // 已有南下直击判据能识别的目标保持既有回防口径（满池隔离）；本函数只补盲区：
  // 敌车对着钢/砖绕行、横移变道或尚未满足原剂量门时，沿当前朝向漏检的南下直击车。
  if (southStrikeThreat(world, t)) return false
  if (tankGridRow(t) >= GRID - 2) return false
  if (!downwardStrikeColumn(world, t)) return false
  // 用户口径 2026-12-21：需要 ≥3 次转弯才进入直击基地/环墙位置的车不提升优先级。
  return reachFiringWithinTwoTurns(world, t)
}

/**
 * 可升入 south_lane 优先级的深南威胁（g5-t2500）：玩家中心列与敌车中心列距 <3 时
 * 交给普通近身 HUNT（不占 south_lane tier、不算 threatensBase 补强）。
 * 回防/冲刺仍用 `southDeepStrikeThreat` 原始判据。
 */
export function southDeepPriorityThreat(world: World, player: Tank, t: Tank): boolean {
  if (!southDeepStrikeThreat(world, player, t)) return false
  return Math.abs(centerCol(player) - centerCol(t)) >= 3
}

/** 既有南下/底行直击威胁，或纵坐标 ≥ 玩家两倍的南下直击威胁。 */
export function southReturnThreat(world: World, player: Tank | null | undefined, t: Tank): boolean {
  if (southStrikeThreat(world, t)) return true
  return southDeepStrikeThreat(world, player, t)
}

/** 最紧迫的南下/底行直击威胁（优先给定目标；否则取离底行最近的一辆）。纯查询、零分配。 */
export function southStrikeTarget(world: World, preferred?: Tank | null): Tank | null {
  if (preferred && southStrikeThreat(world, preferred)) return preferred
  let best: Tank | null = null
  let bestRows = 999
  const tanks = world.allTanks
  for (let i = 0; i < tanks.length; i++) {
    const t = tanks[i]!
    if (t === preferred) continue
    if (!southStrikeThreat(world, t)) continue
    const r = southRowsToBottom(t)
    if (r < bestRows) {
      bestRows = r
      best = t
    }
  }
  return best
}

/**
 * 用户口径 2026-12-19（g5 0:15）：玩家距底行 ≥ 目标敌车距底行的两倍 ⇒ 必须一路直行回防；
 * 敌车已在底行而玩家尚未到底行（距底行 ≥ 0）同样成立。
 */
export function southDashCondition(player: Tank, threat: Tank): boolean {
  const pd = southRowsToBottom(player)
  if (pd <= 0) return false
  const ed = southRowsToBottom(threat)
  return ed === 0 || pd >= 2 * ed
}

/** 两列（2×2 足迹）之间向下射线是否无砖/钢/基地阻挡（子弹走 enemy 两列）。 */
export function southColumnShotClear(
  world: World,
  col: number,
  fromRow: number,
  toRow: number,
): boolean {
  if (col < 0 || col + 1 >= GRID) return false
  const grid = world.tileMap.grid
  const r1 = Math.min(GRID - 1, toRow + 1)
  for (let r = fromRow; r <= r1; r++) {
    for (let c = col; c <= col + 1; c++) {
      const tile = grid[r]![c]!
      if (tile === 'brick' || tile === 'steel' || tile === 'base') return false
    }
  }
  return true
}

/**
 * 用户口径 2026-12-19（g11 0:26）：玩家在「南下转直击」敌车侧后方，能否迅速进入其所在列
 * 向其开火 —— 敌车在玩家下方 ≥2 行、横向格差 ≤2、横移足迹可通行、同列向下射线无阻挡。
 */
export function southCanChaseColumn(world: World, player: Tank, t: Tank): boolean {
  if (!t.alive || t.allegiance !== 'enemy') return false
  if (!southStrikeThreat(world, t)) return false
  const pr = tankGridRow(player)
  const pc = tankGridCol(player)
  const er = tankGridRow(t)
  const ec = tankGridCol(t)
  if (er <= pr + 1) return false
  // 「就在侧后方」：只处理纵向 3–8 格的近身追击（更远交给常规回防/守位）。
  if (er - pr > 8) return false
  if (southRowsToBottom(t) < 3) return false
  if (Math.abs(ec - pc) > 2) return false
  if (!southColumnShotClear(world, ec, pr, er)) return false
  const tm = world.tileMap
  const lo = Math.min(pc, ec)
  const hi = Math.max(pc, ec) + 1
  for (let r = pr; r <= pr + 1; r++) {
    for (let c = lo; c <= hi; c++) {
      if (c < 0 || c >= GRID || r < 0 || r >= GRID) return false
      if (c >= pc && c <= pc + 1) continue
      if (!isPassable(tm, c, r, false)) return false
    }
  }
  return true
}

/** 可快速进入列开火的优先南下敌车（优先给定目标；否则选横向格差最小的）。 */
export function southQuickColumnEnemy(
  world: World,
  player: Tank,
  preferred?: Tank | null,
): Tank | null {
  let best: Tank | null = null
  let bestGap = 99
  const tanks = world.allTanks
  const pc = tankGridCol(player)
  if (preferred && southCanChaseColumn(world, player, preferred)) {
    best = preferred
    bestGap = Math.abs(tankGridCol(preferred) - pc)
  }
  for (let i = 0; i < tanks.length; i++) {
    const t = tanks[i]!
    if (t === preferred) continue
    if (!southCanChaseColumn(world, player, t)) continue
    const gap = Math.abs(tankGridCol(t) - pc)
    if (gap < bestGap) {
      bestGap = gap
      best = t
    }
  }
  return best
}

/** 是否还有另一辆（非自身）南下转直击威胁（g11 0:26「有两辆」同场南下）。 */
function southHasPeerStrike(world: World, t: Tank): boolean {
  const tanks = world.allTanks
  for (let i = 0; i < tanks.length; i++) {
    const u = tanks[i]!
    if (u === t) continue
    if (southStrikeThreat(world, u)) return true
  }
  return false
}

/** 是否属于「有南下转直击敌车 ⇒ 立即回防」的范围（g5 剂量门；基地受损 + 多辆南下威胁时含 g11 入列开火）。 */
export function southReturnWorthy(world: World, player: Tank, t: Tank): boolean {
  if (!t.alive || t.allegiance !== 'enemy') return false
  if (!player.alive || southRowsToBottom(player) <= 0) return false
  if (!southStrikeThreat(world, t)) return southDeepStrikeThreat(world, player, t)
  if (southReturnUrgent(player, t)) return true
  if (world.baseHp >= world.baseMaxHp) return false
  if (!southHasPeerStrike(world, t)) return false
  return southCanChaseColumn(world, player, t)
}

/** g11 0:26 的入列追击模式：基地受损 + 多辆南下威胁 + 能迅速进入当前目标所在列开火。 */
export function southQuickChaseActive(
  world: World,
  player: Tank,
  preferred?: Tank | null,
): boolean {
  if (!preferred || !preferred.alive || preferred.allegiance !== 'enemy') return false
  if (world.baseHp <= 0 || world.baseHp >= world.baseMaxHp) return false
  if (world.freezeTimer > 0) return false
  if (!player.alive || southRowsToBottom(player) <= 0) return false
  // 只接管 g11 的「可入列开火」分支；g5 的冲刺距离比分支由 `southDashActive` 单独管。
  if (southReturnUrgent(player, preferred)) return false
  if (!southReturnWorthy(world, player, preferred)) return false
  if (!southCanChaseColumn(world, player, preferred)) return false
  return !hasOtherDefendThreat(world, preferred.id)
}

/** 最紧迫的需立即回防南下威胁（优先给定目标；否则离底行最近）。 */
export function southReturnTarget(
  world: World,
  player: Tank,
  preferred?: Tank | null,
): Tank | null {
  if (preferred && southReturnWorthy(world, player, preferred)) return preferred
  let best: Tank | null = null
  let bestRows = 999
  const tanks = world.allTanks
  for (let i = 0; i < tanks.length; i++) {
    const t = tanks[i]!
    if (t === preferred) continue
    if (!southReturnWorthy(world, player, t)) continue
    const r = southRowsToBottom(t)
    if (r < bestRows) {
      bestRows = r
      best = t
    }
  }
  return best
}

/**
 * 「立即回防」的剂量门：敌车已进入底行上方 `SOUTH_BOTTOM_WARN_ROWS` 格内，或玩家已被拉开
 * ≥ 两倍底行距离（必须冲刺）。避免把地图中段任意朝下车都当成必须放弃进攻的回防目标。
 */
export function southReturnUrgent(player: Tank, threat: Tank): boolean {
  const pd = southRowsToBottom(player)
  if (pd <= 0) return false
  const ed = southRowsToBottom(threat)
  if (ed <= SOUTH_BOTTOM_WARN_ROWS) return true
  return pd >= 2 * ed
}

/** 满足「立即回防」剂量门的最紧迫南下/底行直击威胁。纯查询、零分配。 */
export function southUrgentStrikeTarget(
  world: World,
  player: Tank,
  preferred?: Tank | null,
): Tank | null {
  const qualifies = (t: Tank): boolean =>
    southDeepStrikeThreat(world, player, t) ||
    (southStrikeThreat(world, t) && southReturnUrgent(player, t))
  if (preferred && qualifies(preferred)) return preferred
  let best: Tank | null = null
  let bestRows = 999
  const tanks = world.allTanks
  for (let i = 0; i < tanks.length; i++) {
    const t = tanks[i]!
    if (t === preferred) continue
    if (!qualifies(t)) continue
    const r = southRowsToBottom(t)
    if (r < bestRows) {
      bestRows = r
      best = t
    }
  }
  return best
}

/** 必须一路直行回防（中间不转头打敌人 / 不绕路拾取）。只看当前跟踪的「目标敌车」：
 *  - 只接管南下途中（距底行 >0）：玩家距底行 ≥ 2× 敌车距底行（g5 0:15：18 ≥ 2×9），
 *    且没有其它 DEFEND 目标；
 *  - 已在底行直击位的目标交给底行封路站位（`bottom-row-lane`）+ `defendTravel`，
 *    这里不再全局禁开火（满池隔离：ed=0 接管会把低血守家局打成哑火）。
 */
export function southDashActive(world: World, player: Tank, preferred?: Tank | null): boolean {
  if (!player.alive || southRowsToBottom(player) <= 0) return false
  if (!preferred || !preferred.alive || preferred.allegiance !== 'enemy') return false
  const deep = southDeepStrikeThreat(world, player, preferred)
  if (!deep && !southStrikeThreat(world, preferred)) return false
  // 还有其它 DEFEND 目标时优先守家（不为单一南下车放空其它基地威胁）。
  if (hasOtherDefendThreat(world, preferred.id)) return false
  const ed = southRowsToBottom(preferred)
  if (ed === 0) return false
  if (deep) return true
  const pd = southRowsToBottom(player)
  return southDashCondition(player, preferred) && (ed >= 2 || pd >= 4)
}

/**
 * 是否「南下转直击」且距底行 ≤4 格（南下途中或已在底行横射）。
 */
export function southBottomApproachThreat(world: World, t: Tank): boolean {
  if (!t.alive || t.allegiance !== 'enemy') return false
  const row = tankGridRow(t)
  if (row > BASE_POS.row) return false
  if (BASE_POS.row - row > SOUTH_BOTTOM_WARN_ROWS) return false
  if (row < GRID - 2) return downLaneFiringThreat(world, t)
  return bottomRowLaneThreat(world.tileMap, t, world.frame)
}

/** 距底行 ≤ `maxRows` 格的南下/底行直击威胁（紧急回防/开火门的统一口径）。 */
export function southNearBottomStrike(world: World, t: Tank, maxRows = 3): boolean {
  return southStrikeThreat(world, t) && southRowsToBottom(t) <= maxRows
}

/**
 * 目标层 `southUrgent` 口径：深南威胁，或朝下直射车已进近基地/基地列走廊 ±5/±6。
 * （原 `goal-planner.ts` 内联闭包，集中到此避免与 `southStrikeThreat` 双份维护。）
 */
export function southUrgentThreat(world: World, player: Tank | null, t: Tank): boolean {
  if (player && southDeepStrikeThreat(world, player, t)) return true
  if (!downLaneFiringThreat(world, t)) return false
  if (southLanePriorityThreat(world, t)) return true
  const cc = centerCol(t)
  return cc >= BASE_POS.col - 5 && cc <= BASE_POS.col + 6
}
