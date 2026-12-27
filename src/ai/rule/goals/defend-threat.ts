/**
 * defend-threat.ts — 「这辆敌车正在威胁基地」的**唯一判定**（2026-12-13 用户口径）。
 *
 * 定义：DEFEND 表征「基地处于威胁中的片段」，**没有目标格**。所有正在威胁基地的敌车都是
 * defend target，按威胁分排序。四条判据（并集）：
 *
 *   c1/c2 `onFiringPosition` —— 站在能直射基地或环墙的格上，或它 4 邻格里有这种格；
 *   c3    A* 走格数 ≤ `DEFEND_ASTAR_RADIUS`（从环墙出发的多源 BFS，不穿砖/钢/水）；
 *   c4    沿当前朝向，到基地/环墙之间**正好隔 2 块砖**（钢 ⇒ 永不可能）；
 *   c5    `bottomRowLaneThreat`（用户口径 2026-12-14）—— 底行、炮口朝东/西、与基地/环墙
 *         之间**没有钢**（砖不算：砖能打掉）⇒ 沿当前朝向能打进基地/环墙。
 *         用途：底行游走的车在环墙还在时就提前进 DEFEND，不等它把墙打穿。
 *
 * 与旧版的差别（旧版 = 语料 v2 标签口径 + 12 格半径门）：
 *   · 去掉「曼哈顿 ≤6 且 not_aligned」兜底，换成 A* 判据（路径距离，不受墙外绕路欺骗）；
 *   · 去掉 12 格半径门——语料标签本来就没有这道门（实测标签 24.1% vs 带门 12.1%）；
 *   · 新增 c4（「再打两块墙就能直射」的前瞻情形）。
 *
 * 口径限制：c4 走**格心射线**，不是 `seal.ts` 的 4px 弹丸带；跨格边界会差一格。
 *
 * 缓存：`firingMap` / BFS 距离场都只依赖地形，按 `TileMap.revision` 精确失效（§127 同一约定），
 * 所以单次调用也不会重复建图。
 */
import { BASE_POS, CELL, GRID, TICK_MS, type Direction } from '../../../constants'
import { DIR_DX, DIR_DY, DIR_VECTORS, dirIdx } from '../../../utils/direction'
import { isBaseRingCell, RING_CELLS } from '../../../utils/base-ring'
import { laneAhead, ringBricksLeft } from '../core/seal'
import { laneAlignDir } from '../predict/threat'
import type { TileMap } from '../../../game/TileMap'
import type { World } from '../../../game/World'
import type { Tank } from '../../../types'

export interface CellXY {
  col: number
  row: number
}

/** c3 的 A* 半径（格，走格数）。 */
export const DEFEND_ASTAR_RADIUS = 6

const N = GRID * GRID

const DIRS: ReadonlyArray<{ dc: number; dr: number }> = [
  { dc: 0, dr: -1 },
  { dc: 0, dr: 1 },
  { dc: -1, dr: 0 },
  { dc: 1, dr: 0 },
]

const PASSABLE = new Set(['empty', 'grass', 'ice'])

export function cellOfTank(t: Tank): CellXY {
  return { col: Math.floor(t.x / CELL), row: Math.floor(t.y / CELL) }
}

// ------------------------------------------------------------------ 地形缓存

let cacheTiles: TileMap | null = null
let cacheRev = -1
let cacheFiring: Map<number, CellXY> = new Map()
let cacheField: Int16Array = new Int16Array(N).fill(-1)

/** 当前仍是砖/钢、可作为射击目标的环墙格。 */
function liveRingTargets(tm: TileMap): CellXY[] {
  const out: CellXY[] = []
  for (let i = 0; i < RING_CELLS.length; i++) {
    const c = RING_CELLS[i]!
    const tile = tm.get(c.col, c.row)
    if (tile === 'brick' || tile === 'steel') out.push(c)
  }
  return out
}

/**
 * 可直射基地/环墙的站位 → 它能直射到的目标格（base 或环墙格）。
 * 与 v2 标签 `computeFiringPositions` 逐行同构。
 */
export function computeFiringPositions(tm: TileMap): Map<number, CellXY> {
  const targets: CellXY[] = [
    { col: BASE_POS.col, row: BASE_POS.row },
    { col: BASE_POS.col + 1, row: BASE_POS.row },
    { col: BASE_POS.col, row: BASE_POS.row + 1 },
    { col: BASE_POS.col + 1, row: BASE_POS.row + 1 },
    ...liveRingTargets(tm),
  ]
  const map = new Map<number, CellXY>()
  for (let i = 0; i < targets.length; i++) {
    const t = targets[i]!
    for (let d = 0; d < DIRS.length; d++) {
      const { dc, dr } = DIRS[d]!
      let col = t.col + dc
      let row = t.row + dr
      while (col >= 0 && col < GRID && row >= 0 && row < GRID) {
        const tile = tm.get(col, row)
        if (tile === 'brick' || tile === 'steel' || tile === 'base') break
        const idx = row * GRID + col
        if (!map.has(idx)) map.set(idx, t)
        col += dc
        row += dr
      }
    }
  }
  return map
}

/**
 * 从环墙格出发的多源 BFS（dist 0 = 环墙），只走坦克能站的格。
 * 只展开到 `DEFEND_ASTAR_RADIUS + 1`，更远的一律记 99（判据用不到）。
 */
export function buildDefendField(tm: TileMap): Int16Array {
  const field = new Int16Array(N).fill(-1)
  const queue = new Int32Array(N)
  let head = 0
  let tail = 0
  for (let i = 0; i < RING_CELLS.length; i++) {
    const c = RING_CELLS[i]!
    const idx = c.row * GRID + c.col
    if (field[idx] !== -1) continue
    field[idx] = 0
    queue[tail++] = idx
  }
  const grid = tm.grid
  const cap = DEFEND_ASTAR_RADIUS + 1
  while (head < tail) {
    const idx = queue[head++]!
    const d = field[idx]!
    if (d >= cap) continue
    const col = idx % GRID
    const row = (idx / GRID) | 0
    for (let k = 0; k < DIRS.length; k++) {
      const nc = col + DIRS[k]!.dc
      const nr = row + DIRS[k]!.dr
      if (nc < 0 || nc >= GRID || nr < 0 || nr >= GRID) continue
      const ni = nr * GRID + nc
      if (field[ni] !== -1) continue
      if (!PASSABLE.has(grid[nr]![nc]!)) continue
      field[ni] = d + 1
      queue[tail++] = ni
    }
  }
  return field
}

function ensureCache(tm: TileMap): void {
  if (cacheTiles === tm && cacheRev === tm.revision) return
  cacheFiring = computeFiringPositions(tm)
  cacheField = buildDefendField(tm)
  cacheTiles = tm
  cacheRev = tm.revision
}

/** 地形相关的缓存（测试/工具可显式预热；不预热就按 `revision` 惰性建）。 */
export function defendTerrainCache(tm: TileMap): {
  firing: Map<number, CellXY>
  field: Int16Array
} {
  ensureCache(tm)
  return { firing: cacheFiring, field: cacheField }
}

// ------------------------------------------------------------------ 四条判据

/** 敌车是否「站/贴」在可直射基地的格位上（c1 + c2）。 */
export function onFiringPosition(enemy: CellXY, firing: Map<number, CellXY>): boolean {
  if (firing.has(enemy.row * GRID + enemy.col)) return true
  for (let d = 0; d < DIRS.length; d++) {
    const { dc, dr } = DIRS[d]!
    const col = enemy.col + dc
    const row = enemy.row + dr
    if (col < 0 || col >= GRID || row < 0 || row >= GRID) continue
    if (firing.has(row * GRID + col)) return true
  }
  return false
}

/**
 * 沿当前朝向，到基地/环墙之间隔了几块砖（c4 的度量）。
 *   0 = 已经是直射位（射线直接撞到基地/环墙）；2 = 再打两块砖才通；99 = 钢/出界/不通。
 */
const BA_CACHE_SIZE = 256
const _baTm: Array<TileMap | null> = Array.from({ length: BA_CACHE_SIZE }, () => null)
const _baRev = new Int32Array(BA_CACHE_SIZE)
const _baCol = new Int32Array(BA_CACHE_SIZE)
const _baRow = new Int32Array(BA_CACHE_SIZE)
const _baDi = new Int8Array(BA_CACHE_SIZE).fill(-1)
const _baRes = new Int16Array(BA_CACHE_SIZE)

export function bricksAhead(tm: TileMap, t: Tank): number {
  const di = dirIdx(t.dir)
  const c0 = (t.x / CELL) | 0
  const r0 = (t.y / CELL) | 0
  const i = (c0 * 31 + r0 * 17 + di * 7) & (BA_CACHE_SIZE - 1)
  if (
    _baTm[i] === tm &&
    _baRev[i] === tm.revision &&
    _baCol[i] === c0 &&
    _baRow[i] === r0 &&
    _baDi[i] === di
  )
    return _baRes[i]!
  const res = computeBricksAhead(tm, c0, r0, di)
  _baTm[i] = tm
  _baRev[i] = tm.revision
  _baCol[i] = c0
  _baRow[i] = r0
  _baDi[i] = di
  _baRes[i] = res
  return res
}

function computeBricksAhead(tm: TileMap, c0: number, r0: number, di: number): number {
  const dx = DIR_DX[di]!
  const dy = DIR_DY[di]!
  if (dx === 0 && dy === 0) return 99
  const grid = tm.grid
  // 旧实现用左上角 cellOfTank；保留其口径（x/CELL 向下取整）。
  let col = c0 + dx
  let row = r0 + dy
  let bricks = 0
  for (let k = 0; k < 40; k++) {
    if (col < 0 || col >= GRID || row < 0 || row >= GRID) return 99
    const tile = grid[row]![col]!
    if (tile === 'base') return bricks
    if (tile === 'steel') return 99
    if (tile === 'brick') {
      // 环墙砖本身就是直射目标：到它为止，砖数就是答案。
      if (isBaseRingCell(col, row)) return bricks
      bricks += 1
      if (bricks > 8) return 99
    }
    col += dx
    row += dy
  }
  return 99
}

/**
 * c5（用户口径 2026-12-14）：底行、炮口朝东/西、与基地/环墙之间没有**钢**。
 * 沿炮口方向看子弹实际走的那一行：钢 ⇒ 隔离（永远打不通）；碰到 base 或环墙格 ⇒ 是威胁；
 * 砖直接跳过（一发就能打掉，且环墙砖本身也在目标表里）。
 */
/** 「最近 100 拍内炮口朝东/西」的窗口（拍 = 1/60 s）。 */
export const BOTTOM_ROW_RECENT_TICKS = 100

/**
 * 从 `col` 沿 `step`（±1）在 `row` 上扫到基地/环墙；中间有钢 ⇒ 假。
 * 中间隔着**多块砖**（>1，环墙砖本身不算）⇒ 假（g13：底行右侧 1753 与基地之间仍有砖墙，
 * 不是「下一发就能打到家」，不该把它当 DEFEND 威胁把玩家从南下拦截位拉走）。
 */
const LRB_CACHE_SIZE = 128
const _lrbTm: Array<TileMap | null> = Array.from({ length: LRB_CACHE_SIZE }, () => null)
const _lrbRev = new Int32Array(LRB_CACHE_SIZE)
const _lrbCol = new Int16Array(LRB_CACHE_SIZE)
const _lrbRow = new Int16Array(LRB_CACHE_SIZE)
const _lrbStep = new Int8Array(LRB_CACHE_SIZE)
const _lrbRes = new Uint8Array(LRB_CACHE_SIZE)

function laneReachesBase(tm: TileMap, col: number, row: number, step: number): boolean {
  if (row < 0 || row >= GRID) return false
  const i = (col * 29 + row * 13 + step) & (LRB_CACHE_SIZE - 1)
  if (
    _lrbTm[i] === tm &&
    _lrbRev[i] === tm.revision &&
    _lrbCol[i] === col &&
    _lrbRow[i] === row &&
    _lrbStep[i] === step
  ) {
    return _lrbRes[i] === 1
  }
  const res = computeLaneReachesBase(tm, col, row, step)
  _lrbTm[i] = tm
  _lrbRev[i] = tm.revision
  _lrbCol[i] = col
  _lrbRow[i] = row
  _lrbStep[i] = step
  _lrbRes[i] = res ? 1 : 0
  return res
}

function computeLaneReachesBase(tm: TileMap, col: number, row: number, step: number): boolean {
  const grow = tm.grid[row]!
  let bricks = 0
  for (let x = col + step; x >= 0 && x < GRID; x += step) {
    const tile = grow[x]!
    if (tile === 'steel') return false // 钢隔离 ⇒ 永远威胁不到
    if (tile === 'base') return true
    if (isBaseRingCell(x, row)) return true // 环墙（砖/空都算：它已经能打到这面墙）
    if (tile === 'brick') {
      bricks += 1
      if (bricks > 1) return false
    }
  }
  return false
}

/**
 * c5（用户口径 2026-12-14）：底行、炮口朝东/西、与基地/环墙之间没有**钢**。
 * 沿炮口方向看子弹实际走的那一行：钢 ⇒ 隔离（永远打不通）；碰到 base 或环墙格 ⇒ 是威胁；
 * 砖直接跳过（一发就能打掉，且环墙砖本身也在目标表里）。
 * 炮口现在不朝东/西，但 `lastHorizFrame` 在 `BOTTOM_ROW_RECENT_TICKS` 拍内
 * （用户口径：底行敌人即使现在转开了，之前 100 拍有过就能随时转回来）⇒ 两个水平方向都算。
 */
export function bottomRowLaneThreat(tm: TileMap, t: Tank, frame?: number): boolean {
  const col = Math.floor(t.x / CELL)
  const row = Math.floor(t.y / CELL)
  if (row < GRID - 2) return false // 车身必须压到最底两行
  // 弹丸从车心出生（4px 宽）：判定用它实际走的那一行，不用车身左上角。
  const laneRow = Math.floor((t.y + t.h / 2 - 2) / CELL)
  if (laneRow < GRID - 2) return false
  const di = dirIdx(t.dir)
  const dx = DIR_DX[di]!
  if (dx !== 0) {
    // 底行横向车随时可以回头（用户口径 2026-12-17，g19 k=1320）：左右两个方向都算，
    // 只要某一侧无钢可直达基地/环墙，它就是基地威胁（与「最近 100 拍横过」同一口径）。
    return laneReachesBase(tm, col, laneRow, -1) || laneReachesBase(tm, col, laneRow, 1)
  }
  const last = t.lastHorizFrame
  if (frame === undefined || last === undefined) return false
  if (frame - last > BOTTOM_ROW_RECENT_TICKS) return false
  return laneReachesBase(tm, col, laneRow, -1) || laneReachesBase(tm, col, laneRow, 1)
}

/**
 * 底行直击对齐待完成（s34-t58 t2161）：底行贴边横车（距边墙 ≤1 格）已把炮口打到
 * 环墙/基地、正朝基地一侧推进且即将开火（剩 1..12 拍）时，玩家与它错开 <1 格
 * （turn snap 后会停在邻行）应先对齐弹道，不从错位行转向侧射/松枪，避免把 hold
 * 拉偏、下一拍敌弹穿过打掉环墙/基地；对齐后正常开火/对消。
 */
export function bottomLaneAlignPending(world: World, player: Tank, enemy: Tank): boolean {
  if (!enemy.alive || enemy.allegiance !== 'enemy' || (enemy.spawnTimer ?? 0) > 0) return false
  if (enemy.kind !== 'fast') return false
  if (enemy.dir !== 'left' && enemy.dir !== 'right') return false
  if (!bottomRowLaneThreat(world.tileMap, enemy, world.frame)) return false
  // 当前炮口弹道必须已经打到环墙/基地（普通墙挡住时不抢占开火/走位）。
  const lane = laneAhead(world, enemy)
  if (lane !== 'ring' && lane !== 'base') return false
  // 只在敌车真的朝基地一侧推进、且玩家卡在它与基地之间时才算是直击对位。
  const ec = Math.floor((enemy.x + enemy.w / 2) / CELL)
  const pc = Math.floor((player.x + player.w / 2) / CELL)
  const onLeft = ec + 1 < BASE_POS.col
  if (onLeft ? enemy.dir !== 'right' : enemy.dir !== 'left') return false
  // 只收底角贴边（距边墙 ≤1 格）横车：这类刚折返/贴边的直击位才会在错位行
  // 被转向侧射把 hold 拉走；离边墙更远的横车已有足够横向窗口，不抢开火。
  if (onLeft) {
    if (enemy.x > CELL) return false
  } else if (enemy.x + enemy.w < GRID * CELL - CELL) return false
  if (onLeft) {
    if (!(pc > ec + 1 && pc < BASE_POS.col)) return false
  } else if (!(pc > BASE_POS.col + 1 && pc < ec)) return false
  // 只在敌车即将开火（还剩 1..12 拍）时才抢占开火/走位：冷却还长或已经就绪
  // （当前就能开火）时照常走位/顺手开火，不拦已有命中解。
  const iv = enemy.nextFireInterval ?? 0
  if (!(iv > 0)) return false
  const rem = iv - (world.frame * TICK_MS - (enemy.lastFire ?? -9999))
  if (rem <= 0 || rem > 12 * TICK_MS) return false
  const ad = laneAlignDir(player, enemy)
  if (ad === null) return false
  return Math.abs(player.y - enemy.y) <= CELL
}

/**
 * 「沿当前方向直行到头可抵达直射位」的前瞻威胁（用户口径 2026-12-14）：
 * 敌车朝下、它那一列一路开到底行无钢、且底行朝基地方向能直达 base/环墙 ⇒ 它终将站上直射位。
 * 与 `bottomRowLaneThreat` 的区别：那一条要求车已经在底行，这一条在它还在北边时就预警。
 * 单一来源：目标层优先级（auto-goal）与站位层截击位（controller）共用。
 */
const DLF_CACHE_SIZE = 128
const _dlfTm: Array<TileMap | null> = Array.from({ length: DLF_CACHE_SIZE }, () => null)
const _dlfRev = new Int32Array(DLF_CACHE_SIZE)
const _dlfCol = new Int16Array(DLF_CACHE_SIZE)
const _dlfRow = new Int16Array(DLF_CACHE_SIZE)
const _dlfRes = new Uint8Array(DLF_CACHE_SIZE)

export function downLaneFiringThreat(world: { tileMap: TileMap }, t: Tank): boolean {
  // 只有朝下的车可能成立（v.dy > 0）；其余方向直接 false（原实现同判）。
  if (t.dir !== 'down') return false
  const tm = world.tileMap
  const col = Math.floor(t.x / CELL)
  const row = Math.floor(t.y / CELL)
  const i = (col * 37 + row * 11 + 5) & (DLF_CACHE_SIZE - 1)
  if (_dlfTm[i] === tm && _dlfRev[i] === tm.revision && _dlfCol[i] === col && _dlfRow[i] === row) {
    return _dlfRes[i] === 1
  }
  const res = computeDownLaneFiringThreat(world, t)
  _dlfTm[i] = tm
  _dlfRev[i] = tm.revision
  _dlfCol[i] = col
  _dlfRow[i] = row
  _dlfRes[i] = res ? 1 : 0
  return res
}

function computeDownLaneFiringThreat(world: { tileMap: TileMap }, t: Tank): boolean {
  const v = DIR_VECTORS[t.dir]
  if (v.dy <= 0) return false
  const col = Math.floor(t.x / CELL)
  const row = Math.floor(t.y / CELL)
  const bottom = BASE_POS.row
  if (row >= bottom || col < 0 || col > GRID - 2) return false
  const tm = world.tileMap
  for (let r = row + 1; r <= bottom; r++) {
    if (tm.get(col, r) === 'steel') return false
  }
  const step = BASE_POS.col >= col ? 1 : -1
  for (let c = col + step; c >= 0 && c < GRID; c += step) {
    const tile = tm.get(c, bottom)
    if (tile === 'steel') return false
    if (tile === 'base' || isBaseRingCell(c, bottom)) return true
  }
  return false
}

/**
 * 南下车进入主 HUNT 优先的最低中心行（g0 k=306 的 965 在中心行 11 转南下，
 * 任意列都算；低于该行的最北端朝下车仍不抢主目标）。
 */
export const SOUTH_LANE_MIN_ROW = 10

/** 追击判定：中心格距 ≥ 该值才按「追击南下敌车」禁转向打其它非基地威胁；更近按贴身交战。 */
export const SOUTH_CHASE_MIN_DIST = 20

/**
 * 南下直射车纳入「主 HUNT 优先」前的剂量门：近基地 / 基地走廊 / 已进下半区（任意列）。
 * 目标层（auto-goal）与执行层（controller 锁定开火）共用，避免两套口径。
 */
export function southLanePriorityThreat(world: { tileMap: TileMap }, t: Tank): boolean {
  if (!downLaneFiringThreat(world, t)) return false
  const cc = Math.floor((t.x + t.w / 2) / CELL)
  const cr = Math.floor((t.y + t.h / 2) / CELL)
  const dBase = Math.abs(cc - BASE_POS.col) + Math.abs(cr - BASE_POS.row)
  if (dBase <= 16) return true
  if (cc >= BASE_POS.col - 4 && cc <= BASE_POS.col + 4) return true
  return cr >= SOUTH_LANE_MIN_ROW
}

/**
 * 底行横车 / 南下直射「前驱」（用户口径 2026-12-16）：比 c5（已经压在底行）早一步的预警。
 * 只要满足任一：已在底行且横向弹道可达基地/环墙（`bottomRowLaneThreat`），或
 * 朝下且该列一路到底后横向可打进基地/环墙（`downLaneFiringThreat`）。
 * 目标层用它做基地带 leash：基地受损且玩家在基地带附近时，不再追 dBase≥18 的远目标
 * （改为 NAVIGATE 到基地带守位/拦截格）。
 */
export function bottomRowPrecursor(world: { tileMap: TileMap; frame?: number }, t: Tank): boolean {
  // 出生闪烁期同样算前驱：车已在出生位、朝向/弹道已经指向基地时，等落地再预警就晚了。
  if (!t.alive || t.allegiance !== 'enemy') return false
  if (bottomRowLaneThreat(world.tileMap, t, world.frame)) return true
  if (!downLaneFiringThreat(world, t)) return false
  // 剂量门（避免「地图最北端任意一辆朝下的车」就把整局钉成 DEFEND）：只有已经接近基地
  // （dBase ≤ 16）或正走基地列走廊（中心列 8–16，走到头就是基地/环墙正面）的南下直射车算前驱。
  const cc = Math.floor((t.x + t.w / 2) / CELL)
  const cr = Math.floor((t.y + t.h / 2) / CELL)
  const dBase = Math.abs(cc - BASE_POS.col) + Math.abs(cr - BASE_POS.row)
  if (dBase <= 16) return true
  return cc >= BASE_POS.col - 4 && cc <= BASE_POS.col + 4
}

/** 拦截几何：与玩家横向至少差这么多列（贴着走就不是「拦截」而是「追车」）。 */
export const EDGE_INTERCEPT_COL_GAP = 5
/** 拦截几何：车已经压到基地行上方这么多行以内才值得提前转场（再远就白跑）。 */
export const EDGE_INTERCEPT_ROW_GAP = 8

/**
 * **拦截剂量门**（用户口径 2026-12-14，已采纳）：方向判据不缩窄（任何能南下到底的方向都要防），
 * 只保留两道剂量门 —— ① 环墙剩 ≤4 块砖 ② 基地 hp ≤50。`RULE_EDGE_INTERCEPT=0` 整体关，
 * `RULE_EDGE_RING=0` / `RULE_EDGE_HP=0` 单独关（复现「全量」臂用）。
 * 目标层（DEFEND 标记）与站位层（截击位）**必须同门**：标记开、截击位关 = 玩家被拉回基地带
 * 干等（g154 拆家 1415→2300 的机制）。
 */
export function edgeGateOpen(world: { tileMap: TileMap; baseHp?: number }): boolean {
  if (ringBricksLeft(world as never) > 4) return false
  if ((world.baseHp ?? 0) > 50) return false
  return true
}

/**
 * **拦截几何**（用户口径 2026-12-14）：这辆车是「直行到头可抵达直射位」的贴边南下车，
 * 且此刻在基地带上方 8 行以内、与玩家横向差 ≥5 列（值得横移去截，而不是原地追）。
 * 纯几何、不看 env —— 剂量门用 `edgeGateOpen`。
 */
export function edgeInterceptThreat(world: { tileMap: TileMap }, player: Tank, t: Tank): boolean {
  if (t.dir !== 'down' || !downLaneFiringThreat(world, t)) return false
  const ec = Math.floor(t.x / CELL)
  const er = Math.floor(t.y / CELL)
  const pc = cellOfTank(player)
  if (Math.abs(ec - pc.col) < EDGE_INTERCEPT_COL_GAP) return false
  if (er > BASE_POS.row - EDGE_INTERCEPT_ROW_GAP) return false
  return true
}

/** 提前拦截的「玩家已在基地带」门（行）：与人类 g154 的拦截位置（row 18–20）对齐。 */
export const APPROACH_MIN_PLAYER_ROW = 18

/**
 * 「正朝基地列横移」的车：不在底行（c5 管那里）、行在基地带、炮口向着基地那一侧、
 * 横向 ≤10 列，且它那一行能一路开到基地带。
 * 依据 x202 g154：人类在 row 18–20 就把它打死（k=380 kill 13→14），规则等它下到底行才认。
 */
export function approachingBaseColumn(tm: TileMap, t: Tank, maxCols = 10): boolean {
  const v = DIR_VECTORS[t.dir]
  if (v.dx === 0) return false
  const c = cellOfTank(t)
  if (c.row < BASE_POS.row - 6 || c.row >= BASE_POS.row - 1) return false
  const dx = BASE_POS.col - c.col
  if (dx === 0 || Math.sign(dx) !== v.dx) return false
  if (Math.abs(dx) > maxCols) return false
  for (let col = c.col + v.dx; col !== BASE_POS.col; col += v.dx) {
    if (!PASSABLE.has(tm.get(col, c.row))) return false
  }
  return true
}

/** 找最值得提前拦的车（横向距离近优先，其次离基地近）。无则 null。 */
export function approachColumnTank(
  world: {
    tileMap: TileMap
    allTanks: readonly Tank[]
  },
  maxCols = 10,
): Tank | null {
  let best: Tank | null = null
  let bestDc = Infinity
  let bestDb = Infinity
  const tanks = world.allTanks
  for (let i = 0; i < tanks.length; i++) {
    const t = tanks[i]!
    if (!t.alive || t.allegiance !== 'enemy' || (t.spawnTimer ?? 0) > 0) continue
    if (!approachingBaseColumn(world.tileMap, t, maxCols)) continue
    const dc = Math.abs(cellOfTank(t).col - BASE_POS.col)
    const db =
      Math.abs(cellOfTank(t).col - BASE_POS.col) + Math.abs(cellOfTank(t).row - BASE_POS.row)
    if (dc < bestDc || (dc === bestDc && db < bestDb)) {
      bestDc = dc
      bestDb = db
      best = t
    }
  }
  return best
}

/**
 * 单辆敌车是否满足 DEFEND 判据。
 * `firing` / `field` 可由调用方预算（批处理便宜）；缺省走按地形 revision 的缓存。
 *
 * **出生闪烁期（`spawnTimer > 0`）同样走完整 DEFEND 判据**（含环墙射击位 / A* / c4 / c5）：
 * 出生位本身若已站在可直射基地/环墙的格位上（或满足其余威胁判据），它落地后第一枪就能拆家
 * —— 不能等无敌结束才进 DEFEND/HUNT（x202 g14：g14 的 bonus armor 在 col12 出生位直射基地，
 * 旧口径等 60 拍无敌结束才认，期间玩家去追了别的车，基地 120→0；窄口径只看 `cellShootsBase`
 * 会漏掉能打环墙的出生位，x202 g111 因此翻正）。
 */
export function isDefendThreat(
  world: { tileMap: TileMap; frame?: number },
  t: Tank,
  firing?: Map<number, CellXY>,
  field?: Int16Array,
): boolean {
  if (!t.alive || t.allegiance !== 'enemy') return false
  const tm = world.tileMap
  if (!firing || !field) ensureCache(tm)
  const f = firing ?? cacheFiring
  const p = field ?? cacheField
  const c = cellOfTank(t)
  if (onFiringPosition(c, f)) return true
  const d = p[c.row * GRID + c.col] ?? -1
  if (d >= 0 && d <= DEFEND_ASTAR_RADIUS) return true
  // 底行横向车的 c4 与 c5 重叠：c4 把「隔着两块砖」当成就差两发（c5 已按 ≤1 块砖收口），
  // g13 k=730 的 1753 在底行右侧、与基地之间还有 2 块砖，c4 单独触发把玩家拉去拦截，
  // 放过了中间南下的 1908。底行横车交给 c5 判定；纵向车仍保留 c4。
  const horizontal = DIR_VECTORS[t.dir].dx !== 0
  if (!(horizontal && c.row >= GRID - 2) && bricksAhead(tm, t) === 2) return true
  return bottomRowLaneThreat(tm, t, world.frame)
}

/**
 * g100 0:27（用户口径 2026-12-20）：基地列附近横向「路过」的敌车 ——
 *   · 横向行驶（dir left/right）且中心列落在基地两列 ±2 内；
 *   · 当前位置满足 DEFEND 威胁判据（如站在/贴着可直射基地/环墙的威胁列）；
 *   · 沿当前横向行进方向到基地列窗口边缘的 2×2 足迹路线无砖/钢/水/基地阻挡
 *     （没有障碍物会卡住它，它可能继续走到基地列转弯）；
 *   · 不是底行 c5 横向威胁（底行横车直接打基地，永不排除）。
 * 这类车只是横穿基地列附近，不该抢走真正「南下转直击」敌车的守家优先级：
 * `defendThreats` / `hasOtherDefendThreat` 将其排除，`rankTargets` 把它压到 south_lane 之下。
 */
export function isHorizontalBaseColumnPasser(
  world: {
    tileMap: TileMap
    frame?: number
    allTanks: readonly Tank[]
    baseHp?: number
    baseMaxHp?: number
  },
  t: Tank,
  firing?: Map<number, CellXY>,
  field?: Int16Array,
): boolean {
  if (!t.alive || t.allegiance !== 'enemy' || (t.spawnTimer ?? 0) > 0) return false
  const v = DIR_VECTORS[t.dir]
  if (v.dx === 0) return false
  const tm = world.tileMap
  if (bottomRowLaneThreat(tm, t, world.frame)) return false
  const tl = cellOfTank(t)
  if (tl.row >= GRID - 2 || tl.row + 1 >= GRID) return false
  const cc = Math.floor((t.x + t.w / 2) / CELL)
  const cr = Math.floor((t.y + t.h / 2) / CELL)
  const baseLo = BASE_POS.col - 1
  const baseHi = BASE_POS.col + 2
  if (cc < baseLo || cc > baseHi) return false
  // 必须朝基地列方向行驶（尚未穿过基地列）：已经横穿过去、正在远离基地列的
  // 横车不会「再回到基地所在列转弯」，不算路过威胁位（否则会误排真守家目标）。
  const baseLeft = BASE_POS.col
  const baseRight = BASE_POS.col + 1
  if (v.dx > 0 && cc > baseRight) return false
  if (v.dx < 0 && cc < baseLeft) return false
  // 已贴近基地（环墙 A* 半径内）的横车是真威胁，不能按「路过」降级。
  if (Math.abs(cc - BASE_POS.col) + Math.abs(cr - BASE_POS.row) <= DEFEND_ASTAR_RADIUS) {
    return false
  }
  if (!firing || !field) ensureCache(tm)
  const f = firing ?? cacheFiring
  const p = field ?? cacheField
  if (!isDefendThreat(world, t, f, p)) return false
  // 2×2 足迹（中心列 = 左上列 + 1）从下一列扫到基地列窗口边缘：有砖/钢/水/基地 = 会被卡住。
  const step = v.dx > 0 ? 1 : -1
  const from = tl.col + step
  const to = step > 0 ? baseHi - 1 : baseLo - 1
  const grid = tm.grid
  const row0 = tl.row
  const row1 = tl.row + 1
  for (let col = from; step > 0 ? col <= to : col >= to; col += step) {
    if (col < 0 || col + 1 >= GRID) return false
    for (let r = row0; r <= row1; r++) {
      const row = grid[r]!
      for (let c = col; c <= col + 1; c++) {
        const tile = row[c]!
        if (tile === 'brick' || tile === 'steel' || tile === 'water' || tile === 'base') {
          return false
        }
      }
    }
  }
  return true
}

/** 当前所有满足 DEFEND 判据的敌车（每拍最多建一次图）。 */
export function defendThreats(world: {
  tileMap: TileMap
  allTanks: readonly Tank[]
  tanks?: readonly Tank[]
  frame?: number
}): Tank[] {
  const { firing, field } = defendTerrainCache(world.tileMap)
  const out: Tank[] = []
  const tanks = world.tanks ?? world.allTanks
  for (let i = 0; i < tanks.length; i++) {
    const t = tanks[i]!
    if (isDefendThreat(world, t, firing, field) && !isRetreatingHarmlessDefendTarget(world, t))
      out.push(t)
  }
  return out
}

/** 除 `exceptId` 之外是否还有其它 defend target（不分配数组，逐车判据）。 */
export function hasOtherDefendThreat(
  world: { tileMap: TileMap; allTanks: readonly Tank[]; tanks?: readonly Tank[]; frame?: number },
  exceptId: number,
): boolean {
  const { firing, field } = defendTerrainCache(world.tileMap)
  const tanks = world.tanks ?? world.allTanks
  for (let i = 0; i < tanks.length; i++) {
    const t = tanks[i]!
    if (t.id === exceptId) continue
    if (isDefendThreat(world, t, firing, field) && !isRetreatingHarmlessDefendTarget(world, t))
      return true
  }
  return false
}

/**
 * 规则 3（用户口径）：DEFEND 目标与基地无交叉列、正向北远离基地、且其路线前方
 * ≥4 格为空时，可暂时移除其 DEFEND 标识（去捡高/中价值道具，不再被拉回守位）。
 * 只看 2×2 足迹两列与上方 4 行两列方格是否均可通行（PASSABLE）。
 */
export function isRetreatingHarmlessDefendTarget(world: { tileMap: TileMap }, t: Tank): boolean {
  if (!t.alive || t.allegiance !== 'enemy' || t.dir !== 'up') return false
  const c = cellOfTank(t)
  // 与基地 2×2 占用列（BASE_POS.col..BASE_POS.col+1）无交叉。
  if (c.col + 1 >= BASE_POS.col && c.col <= BASE_POS.col + 1) return false
  if (c.row >= BASE_POS.row) return false
  const tm = world.tileMap
  for (let step = 1; step <= 4; step++) {
    const r = c.row - step
    if (r < 0) return false
    if (!PASSABLE.has(tm.get(c.col, r))) return false
    if (!PASSABLE.has(tm.get(c.col + 1, r))) return false
  }
  return true
}

/**
 * 基地带近身向北撤离的敌车（用户口径 2026-12-27 hard-s24 t1252）：正沿 `up` 实际向远离底行
 * 基地的方向移动、仍在基地下半邻近带内、且贴近玩家（玩家也在下半带）。用于窄门「后方背击 /
 * 紧盯近身撤离车」，不追已撤远的车，也不把玩家从上半区拉离。
 */
export function isNearRetreatingBaseEnemy(t: Tank, player: Tank | null): boolean {
  if (!t.alive || t.allegiance !== 'enemy' || (t.spawnTimer ?? 0) > 0) return false
  if (t.dir !== 'up' || (t.vy ?? 0) >= -0.05) return false
  const cCol = Math.floor((t.x + t.w / 2) / CELL)
  const cRow = Math.floor((t.y + t.h / 2) / CELL)
  if (cRow < 17) return false
  const dBase = Math.abs(cCol - BASE_POS.col) + Math.abs(cRow - BASE_POS.row)
  if (dBase > 14) return false
  if (player && player.alive) {
    const pCol = Math.floor((player.x + player.w / 2) / CELL)
    const pRow = Math.floor((player.y + player.h / 2) / CELL)
    if (pRow < 14) return false
    if (Math.abs(cCol - pCol) + Math.abs(cRow - pRow) > 8) return false
  }
  return true
}

/**
 * v2 标签的 `threatCase`：敌车是否与任一基地格/活环墙格同行或同列。
 * 不同行同列 ⇒ `'not_aligned'`。保留给探针/语料对照，不再是 DEFEND 判据。
 */
export function threatCase(enemy: CellXY, tm: TileMap): 'aligned' | 'not_aligned' {
  const targets: CellXY[] = [
    { col: BASE_POS.col, row: BASE_POS.row },
    { col: BASE_POS.col + 1, row: BASE_POS.row },
    { col: BASE_POS.col, row: BASE_POS.row + 1 },
    { col: BASE_POS.col + 1, row: BASE_POS.row + 1 },
    ...liveRingTargets(tm),
  ]
  for (let i = 0; i < targets.length; i++) {
    const t = targets[i]!
    if (enemy.row !== t.row && enemy.col !== t.col) continue
    return 'aligned'
  }
  return 'not_aligned'
}

/** `Direction` 仅为与旧导出同型保留。 */
export type DefendDir = Direction
