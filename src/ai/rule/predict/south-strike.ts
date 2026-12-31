/**
 * predict/south-strike.ts — 「南下/底行直击基地」底层几何判据的单一来源。
 *
 * 原先散落在 `goals/defend-threat.ts` 的 `bottomRowLaneThreat` / `downLaneFiringThreat` /
 * `southLanePriorityThreat` / `bottomRowPrecursor`（含地形 revision 缓存）统一收口到这里。
 * 只读 World/TileMap，纯函数、零 RNG、热路径零分配。
 */
import { BASE_POS, CELL, GRID } from '../../../constants'
import { DIR_DX, DIR_VECTORS, dirIdx } from '../../../utils/direction'
import { isBaseRingCell } from '../../../utils/base-ring'
import type { TileMap } from '../../../game/TileMap'
import type { Tank } from '../../../types'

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
