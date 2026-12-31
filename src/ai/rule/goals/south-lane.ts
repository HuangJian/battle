/**
 * south-lane.ts — 「南下转直击」的响应战术（提前封路、落点对枪、背击/入列/守位）。
 *
 * 直击威胁判据与目标查询已集中到 `goals/south-strike.ts`（底层几何在
 * `predict/south-strike.ts`）；本文件只保留依赖这些判据的站位/封路/对枪战术。
 * 旧导出名通过文末重导出保持兼容（测试与工具 import 不变）。
 *
 * 只读 World、纯函数、零 RNG、热路径零分配（不构造数组/对象）。
 */
import { BASE_POS, BULLET, CELL, GRID, TICK_MS } from '../../../constants'
import { DIR_VECTORS } from '../../../utils/direction'
import { isPassable } from '../../../utils/grid-search'
import type { World } from '../../../game/World'
import type { Tank } from '../../../types'
import { centerCol, tankGridCol, tankGridRow } from '../core/grid'
import { walkDistField } from '../core/distance-field'
import { bulletBaseImpactTicks } from '../core/base-intercept'
import { shotSpawnAtX, shotSpawnAtY } from '../core/shot-model'
import { laneCoverCountOnBox } from '../predict/threat'
import { bottomRowLaneThreat, downLaneFiringThreat } from '../predict/south-strike'
import { hasOtherDefendThreat } from './defend-threat'
import {
  SOUTH_BOTTOM_WARN_ROWS,
  southCanChaseColumn,
  southColumnShotClear,
  southDeepStrikeThreat,
  southReturnWorthy,
  southRowsToBottom,
  southStrikeThreat,
} from './south-strike'

/** 环墙侧墙缺失砖/钢格数（west: col BASE_POS.col-1，east: col BASE_POS.col+2，rows BASE_POS.row-1..GRID-1）。 */
export function ringSideMissingForDual(world: World, side: 'west' | 'east'): number {
  const col = side === 'west' ? BASE_POS.col - 1 : BASE_POS.col + 2
  let missing = 0
  for (let r = BASE_POS.row - 1; r <= GRID - 1; r++) {
    const t = world.tileMap.get(col, r)
    if (t !== 'brick' && t !== 'steel' && t !== 'base') missing += 1
  }
  return missing
}

export interface DualSouthSideInfo {
  target: Tank
  brokenSide: 'west' | 'east'
  side: 'west' | 'east'
  oneShot: boolean
}

/** 双侧 southStrikeThreat 南下、玩家已在二者南边且到底行不比二者慢时：一击毙命优先，其次环墙破损侧。 */
export function dualSouthSidePlan(
  world: World,
  player: Tank | null | undefined,
): DualSouthSideInfo | null {
  if (!player || !player.alive) return null
  let west: Tank | null = null
  let east: Tank | null = null
  for (const t of world.tanks) {
    if (!t.alive || t.allegiance !== 'enemy' || (t.spawnTimer ?? 0) > 0) continue
    if (!southStrikeThreat(world, t)) continue
    const cc = Math.floor((t.x + t.w / 2) / CELL)
    const r2b = southRowsToBottom(t)
    if (cc < BASE_POS.col) {
      if (
        !west ||
        r2b < southRowsToBottom(west) ||
        (r2b === southRowsToBottom(west) && t.id < west.id)
      ) {
        west = t
      }
    } else if (cc > BASE_POS.col + 1) {
      if (
        !east ||
        r2b < southRowsToBottom(east) ||
        (r2b === southRowsToBottom(east) && t.id < east.id)
      ) {
        east = t
      }
    }
  }
  if (!west || !east) return null
  const pr = Math.floor((player.y + player.h / 2) / CELL)
  const wr = Math.floor((west.y + west.h / 2) / CELL)
  const er = Math.floor((east.y + east.h / 2) / CELL)
  if (pr <= wr || pr <= er) return null
  const pr2b = southRowsToBottom(player)
  if (pr2b > southRowsToBottom(west) || pr2b > southRowsToBottom(east)) return null
  const wm = ringSideMissingForDual(world, 'west')
  const em = ringSideMissingForDual(world, 'east')
  const brokenSide: 'west' | 'east' =
    em !== wm
      ? em > wm
        ? 'east'
        : 'west'
      : southRowsToBottom(west) <= southRowsToBottom(east)
        ? 'west'
        : 'east'
  const broken = brokenSide === 'west' ? west : east
  const oneW = west.hp <= player.damage
  const oneE = east.hp <= player.damage
  let target: Tank
  let oneShot = false
  if (oneW || oneE) {
    oneShot = true
    if (oneW && oneE) {
      target =
        southRowsToBottom(east) < southRowsToBottom(west)
          ? east
          : southRowsToBottom(west) < southRowsToBottom(east)
            ? west
            : brokenSide === 'east'
              ? east
              : west
    } else {
      target = oneE ? east : west
    }
  } else {
    target = broken
  }
  return { target, brokenSide, side: target === west ? 'west' : 'east', oneShot }
}
/** 「进入敌人所在列一边赶路一边打」的站位格：敌车列、其上方 2 行（随敌车下行推进）。 */
export function southColumnChaseCell(
  world: World,
  player: Tank,
  t: Tank,
): { col: number; row: number } | null {
  if (!southCanChaseColumn(world, player, t)) return null
  const pr = tankGridRow(player)
  const er = tankGridRow(t)
  const ec = tankGridCol(t)
  return { col: ec, row: Math.max(pr, Math.min(GRID - 2, er - 2)) }
}

export interface SouthBackstabPlan {
  col: number
  row: number
  ticks: number
  /** 当前应去的路线路点（先错开/对齐等待，安全后再并入敌车列）。 */
  guideCol: number
  guideRow: number
}

interface BackstabRoute {
  col: number
  row: number
  ticks: number
  stageCol: number
  stageRow: number
  sideCol: number
  sideRow: number
}

const BACKSTAB_EPS = 0.01

function backstabHorizontalOverlap(ax: number, aw: number, bx: number, bw: number): boolean {
  return ax < bx + bw - BACKSTAB_EPS && ax + aw > bx + BACKSTAB_EPS
}

/** 竖直赶路阶段（x 固定）是否会与向下行驶的敌车相撞。 */
function backstabVerticalMoveHitsEnemy(
  px: number,
  py: number,
  endY: number,
  pW: number,
  pH: number,
  ps: number,
  ex: number,
  ey: number,
  eW: number,
  eH: number,
  ev: number,
): boolean {
  if (!backstabHorizontalOverlap(px, pW, ex, eW)) return false
  const tv = Math.abs(endY - py) / ps
  if (tv <= 0) {
    const diff = py - ey
    return diff > -pH + BACKSTAB_EPS && diff < eH - BACKSTAB_EPS
  }
  const vy = endY >= py ? ps : -ps
  const d0 = py - ey
  const d1 = d0 + (vy - ev) * tv
  const lo = Math.min(d0, d1)
  const hi = Math.max(d0, d1)
  return lo < eH - BACKSTAB_EPS && hi > -pH + BACKSTAB_EPS
}

/** 横向错开身位阶段（y 固定）是否会与向下行驶的敌车相撞。 */
function backstabHorizontalMoveHitsEnemy(
  px: number,
  py: number,
  endX: number,
  pW: number,
  pH: number,
  ps: number,
  ex: number,
  ey: number,
  eW: number,
  eH: number,
  ev: number,
): boolean {
  const t = Math.abs(endX - px) / ps
  if (t <= 0) return false
  // 竖直重叠区间：py - (ey + ev*t) ∈ (-pH, eH)。
  const vLo = (py - ey - eH) / ev
  const vHi = (py - ey + pH) / ev
  // 水平重叠区间：px(t) - ex ∈ (-pW, eW)。
  const d0 = px - ex
  const dvx = (endX - px) / t
  let hLo = -Infinity
  let hHi = Infinity
  if (Math.abs(dvx) < 1e-9) {
    if (!(d0 > -pW + BACKSTAB_EPS && d0 < eW - BACKSTAB_EPS)) return false
  } else {
    const t1 = (-pW + BACKSTAB_EPS - d0) / dvx
    const t2 = (eW - BACKSTAB_EPS - d0) / dvx
    hLo = Math.min(t1, t2)
    hHi = Math.max(t1, t2)
  }
  const lo = Math.max(0, vLo, hLo)
  const hi = Math.min(t, vHi, hHi)
  return hi > lo + 1e-6
}

function backstabTryOrigin(
  world: World,
  player: Tank,
  threat: Tank,
  ec: number,
  eyNow: number,
  startT: number,
  ox: number,
  oy: number,
  ps: number,
  ev: number,
  bv: number,
  hitsNeeded: number,
  shotInterval: number,
  readyTicks: number,
  ticksToBottom: number,
  erNow: number,
): BackstabRoute | null {
  const tm = world.tileMap
  const pc = Math.floor(ox / CELL)
  const pr = Math.floor(oy / CELL)
  const endX = ec * CELL
  const pW = player.w
  const pH = player.h
  const eW = threat.w
  const eH = threat.h
  const ex = threat.x
  const th = Math.abs(endX - ox) / ps
  let bestTicks = Infinity
  let bestRow = -1
  // row 最多 GRID-4：再往下 2×2 足迹已够不到「在敌车上方（北侧）」的条件。
  for (let r = 0; r <= GRID - 4; r++) {
    if (!isPassable(tm, ec, r, false)) continue
    const vLo = Math.min(pr, r)
    const vHi = Math.max(pr, r)
    let ok = true
    for (let rr = vLo; rr <= vHi; rr++) {
      if (!isPassable(tm, pc, rr, false)) {
        ok = false
        break
      }
    }
    if (!ok) continue
    const hLo = Math.min(pc, ec)
    const hHi = Math.max(pc, ec)
    for (let cc = hLo; cc <= hHi; cc++) {
      if (!isPassable(tm, cc, r, false)) {
        ok = false
        break
      }
    }
    if (!ok) continue
    const endY = r * CELL
    const tv = Math.abs(endY - oy) / ps
    if (backstabVerticalMoveHitsEnemy(ox, oy, endY, pW, pH, ps, ex, eyNow, eW, eH, ev)) {
      continue
    }
    const needY = (r + 2) * CELL
    const latStartY = eyNow + ev * tv
    let wait = 0
    if (pc !== ec) {
      if (latStartY < needY - BACKSTAB_EPS) {
        // 只有横向至少隔 2 列时才可在原地等敌车前行；隔 1 列等待会被敌车撞上。
        if (Math.abs(pc - ec) < 2) continue
        wait = (needY - latStartY) / ev
      }
    } else if (latStartY < needY - BACKSTAB_EPS) {
      continue
    }
    const T = tv + wait + th
    const arrEnemyY = eyNow + ev * T
    if (arrEnemyY < needY - BACKSTAB_EPS) continue
    // 玩家与敌车之间不能有砖/钢/基地挡弹（敌车下方已由 southLandingCell 保证）。
    if (r <= erNow && !southColumnShotClear(world, ec, r, erNow)) continue
    const gap0 = Math.max(0, arrEnemyY - needY)
    const follow = Math.min(ps, ev)
    const rel = bv - ev
    let fireAbs = startT + T + readyTicks
    let feasible = true
    for (let hit = 0; hit < hitsNeeded; hit++) {
      if (fireAbs >= ticksToBottom - 0.001) {
        feasible = false
        break
      }
      const gap = gap0 + Math.max(0, ev - follow) * (fireAbs - (startT + T))
      const flight = Math.max(1, Math.ceil((gap + 2) / rel) + 1)
      const hitAbs = fireAbs + flight
      if (hitAbs >= ticksToBottom - 0.001) {
        feasible = false
        break
      }
      fireAbs += shotInterval
    }
    if (!feasible) continue
    const totalTicks = startT + T
    if (totalTicks < bestTicks) {
      bestTicks = totalTicks
      bestRow = r
    }
  }
  if (bestRow < 0) return null
  return {
    col: ec,
    row: bestRow,
    ticks: bestTicks,
    stageCol: pc,
    stageRow: bestRow,
    sideCol: -1,
    sideRow: -1,
  }
}

/**
 * 用户口径 2026-12-20（g151 0:34）：对南下转直击敌车，计算并道到其车道后能否在
 * 落位底行前持续背击击杀。枚举并道路线：原地等待敌车前行错开身位、玩家上/下错开
 * 身位、或先横向错开再并道；分别计算赶路时间与开火间隔/剩余伤害/子弹飞行，取耗时
 * 最少且能击杀的路线。纯查询、零 RNG；不可行/已被敌车挡住返回 null。
 */
export function southBackstabPlan(
  world: World,
  player: Tank,
  threat: Tank,
): SouthBackstabPlan | null {
  if (world.state !== 'playing' || !player.alive) return null
  if (world.freezeTimer > 0) return null
  if (world.baseHp <= 0) return null
  // 玩家已站上底行时交给底行封路/对枪逻辑（g36 底行对枪落点优先）。
  if (Math.floor((player.y + player.h / 2) / CELL) >= GRID - 2) return null
  if (!threat.alive || threat.allegiance !== 'enemy' || (threat.spawnTimer ?? 0) > 0) return null
  const landing = southLandingCell(world, threat)
  if (landing < 0) return null
  if (!southStrikeThreat(world, threat)) return null
  const ec = landing % 25
  const pCellCol = Math.floor(player.x / CELL)
  const colDiff = Math.abs(pCellCol - ec)
  // 既有 ≤2 列并道背击保持原口径；s28-t69 0:08 放宽到 footprint 间隔 ≤2（左列差 3）：
  // 只在「基地满血 + 身位落后于目标」（玩家中心在目标中心北侧）时触发；
  // 基地已受损时优先底行回防，不让 3 列背击抢走守家优先级（Thicket id552 回归）。
  if (colDiff > 3) return null
  if (
    colDiff === 3 &&
    (world.baseHp < world.baseMaxHp ||
      player.y + player.h / 2 >= threat.y + threat.h / 2 + BACKSTAB_EPS)
  )
    return null
  // 同列但玩家在敌车南侧（迎面）时不绕后，交给常规对枪/走位链；同列后方可直接跟车背击。
  if (pCellCol === ec && player.y + player.h > threat.y + BACKSTAB_EPS) return null
  const ey = threat.y
  const ev = threat.speed > 0.05 ? threat.speed : 0
  if (!(ev > 0.05)) return null
  const bottomY = (GRID - 2) * CELL
  if (ey >= bottomY - 0.5) return null
  const ticksToBottom = (bottomY - ey) / ev
  if (ticksToBottom <= 2) return null
  const ps = player.speed > 0.05 ? player.speed : 1
  const bv = player.bulletSpeed > 0.05 ? player.bulletSpeed : 1
  if (!(bv > ev + 0.05)) return null
  const dmg = player.damage > 0 ? player.damage : 1
  const hitsNeeded = Math.max(1, Math.ceil(Math.max(1, threat.hp) / dmg))
  const iv = player.nextFireInterval > 0 ? player.nextFireInterval : 0
  const shotInterval = iv > 0 ? Math.max(1, Math.ceil(iv / TICK_MS)) : 1
  const since = world.frame * TICK_MS - player.lastFire
  const readyTicks = iv > 0 && since < iv ? Math.max(0, Math.ceil((iv - since) / TICK_MS)) : 0
  const px = player.x
  const py = player.y
  const pc = Math.floor(px / CELL)
  const pr = Math.floor(py / CELL)
  let best = backstabTryOrigin(
    world,
    player,
    threat,
    ec,
    ey,
    0,
    px,
    py,
    ps,
    ev,
    bv,
    hitsNeeded,
    shotInterval,
    readyTicks,
    ticksToBottom,
    Math.floor(ey / CELL),
  )
  // 自行错开身位：先横移到敌车列 ±2 的安全列，再竖直赶路/并道（挡住时绕开）。
  const tm = world.tileMap
  for (let s = -1; s <= 1; s += 2) {
    const c2 = ec + 2 * s
    if (c2 < 0 || c2 + 1 >= GRID) continue
    if (c2 === pc && Math.abs(px - c2 * CELL) < 0.01) continue
    if (!isPassable(tm, c2, pr, false)) continue
    const lo = Math.min(pc, c2)
    const hi = Math.max(pc, c2)
    let ok = true
    for (let c = lo; c <= hi; c++) {
      if (!isPassable(tm, c, pr, false)) {
        ok = false
        break
      }
    }
    if (!ok) continue
    const tx = c2 * CELL
    const tSide = Math.abs(tx - px) / ps
    if (
      tSide > 0.001 &&
      backstabHorizontalMoveHitsEnemy(
        px,
        py,
        tx,
        player.w,
        player.h,
        ps,
        threat.x,
        ey,
        threat.w,
        threat.h,
        ev,
      )
    ) {
      continue
    }
    const eySide = ey + ev * tSide
    if (eySide >= bottomY - 0.5) continue
    const plan = backstabTryOrigin(
      world,
      player,
      threat,
      ec,
      eySide,
      tSide,
      tx,
      py,
      ps,
      ev,
      bv,
      hitsNeeded,
      shotInterval,
      readyTicks,
      ticksToBottom,
      Math.floor(eySide / CELL),
    )
    if (plan && (!best || plan.ticks < best.ticks)) {
      plan.sideCol = c2
      plan.sideRow = pr
      best = plan
    }
  }
  if (!best) return null
  // 引导格：按 backstabTryOrigin 计价的路线阶段给引导格。纵向先行腿只在目标并道行明显在玩家上方
  // （`pr - r >= 2`，如 g151 从 row9 北移 row7 错身位）时保留；不用 `pr === r` 当开关——`pr` 随玩家
  // 冰面滑行推进、`r` 随敌车位置逐拍重算，两者速率不同反复交叉，相邻 1 行内翻转 `pr === r` 会让 guideCol
  // 在 ec 与 stageCol(=pc) 之间来回跳（s28-t19 t873–908 两次东转夹一次南行、x 零位移）。
  const r = best.row
  let guideCol = ec
  let guideRow = r
  if (pc === ec) {
    // 已在敌车列且位于北侧后方：随敌车下行保持背击距离（guideRow 对 pr 单调不减）。
    guideRow = Math.max(pr, Math.min(GRID - 2, Math.floor(threat.y / CELL) - 2))
  } else if (best.sideCol >= 0 && pc !== best.sideCol) {
    // 先横向错开身位到 sideCol（仍停留当前行），到列后 pc === sideCol 自然进入并道分支。
    guideCol = best.sideCol
    guideRow = pr
  } else if (pr - r >= 2) {
    guideCol = best.stageCol
    guideRow = r
  }
  return {
    col: best.col,
    row: best.row,
    ticks: best.ticks,
    guideCol,
    guideRow,
  }
}

/**
 * 回防封路格（扫描全部需回防的南下威胁）：g11 当前目标是 col10 时自身无夹缝格，但同场
 * col8 的 armor 仍有「基地侧」封路格 (col10,row24)，取靠近基地的候选。
 */
export function southReturnBlockCell(
  world: World,
  player: Tank,
  preferred?: Tank | null,
): { col: number; row: number } | null {
  let best: { col: number; row: number } | null = null
  let bestScore = Infinity
  const tanks = world.allTanks
  for (let i = 0; i < tanks.length; i++) {
    const t = tanks[i]!
    if (!southReturnWorthy(world, player, t)) continue
    if (southRowsToBottom(t) <= 0) continue
    const cell = southRushBlockCell(world, player, t)
    if (!cell) continue
    const dBase = Math.abs(cell.col + 1 - BASE_POS.col) + Math.abs(cell.row + 1 - BASE_POS.row)
    const pref = t === preferred ? -0.25 : 0
    const score = dBase + pref
    if (score < bestScore) {
      bestScore = score
      best = cell
    }
  }
  return best
}

/** 下半区起始行（中心行口径）：与 goal-pickup LOWER_HALF_ROW 同口径，本地定义避免 goals 依赖环。 */
export const SOUTH_WAVE_LOWER_HALF_ROW = Math.ceil(GRID / 2)
/** 2×2 足迹左上格位于下半区的最低行（row12 ⇒ 中心行 13）。 */
const SOUTH_WAVE_LOWER_HALF_TOP_ROW = SOUTH_WAVE_LOWER_HALF_ROW - 1
/** 触发提前下半区据守的南下可入下半区敌车数下限。 */
export const SOUTH_WAVE_MIN_ENEMIES = 2

function centerRowOf(t: Tank): number {
  return Math.floor((t.y + t.h / 2) / CELL)
}

/** 玩家中心行处于可发起「提前回下半区」的临近带（分界线上 0..2 行）。 */
export function atSouthWaveGuardBand(player: Tank): boolean {
  const r = centerRowOf(player)
  return r >= SOUTH_WAVE_LOWER_HALF_ROW - 2 && r < SOUTH_WAVE_LOWER_HALF_ROW
}

/** 沿当前列 2×2 足迹向下可达的最深 top-left 行；不可通行/越界返回 -1。 */
function southWaveMaxDescentRow(world: World, t: Tank): number {
  const col = tankGridCol(t)
  const row = tankGridRow(t)
  if (col < 0 || col + 1 >= GRID || row < 0 || row + 1 >= GRID) return -1
  const tm = world.tileMap
  let r = row
  while (r <= GRID - 2 && isPassable(tm, col, r, false)) r += 1
  return r - 1
}

/** 该敌车是否属于「南下可顺畅进入下半区」的南下波成员（朝下、未到下半区、当前列通路到 row12）。 */
export function isSouthboundLowerHalfEnemy(world: World, t: Tank): boolean {
  if (!t.alive || t.allegiance !== 'enemy' || (t.spawnTimer ?? 0) > 0) return false
  if (t.dir !== 'down') return false
  if (centerRowOf(t) >= SOUTH_WAVE_LOWER_HALF_ROW) return false
  return southWaveMaxDescentRow(world, t) >= SOUTH_WAVE_LOWER_HALF_TOP_ROW
}

/** 当前满足「朝下且沿当前列 2×2 通路可顺畅进入下半区」的敌车数量（tank 级，非排序对象）。 */
export function southboundLowerHalfWaveCount(world: World): number {
  let count = 0
  const tanks = world.allTanks
  for (let i = 0; i < tanks.length; i++) {
    if (isSouthboundLowerHalfEnemy(world, tanks[i]!)) count += 1
  }
  return count
}

function footprintOverlapsOtherTank(
  world: World,
  player: Tank,
  x: number,
  y: number,
  w: number,
  h: number,
): boolean {
  const tanks = world.allTanks
  for (let i = 0; i < tanks.length; i++) {
    const t = tanks[i]!
    if (t.id === player.id || !t.alive) continue
    if (x < t.x + t.w && x + w > t.x && y < t.y + t.h && y + h > t.y) return true
  }
  return false
}

/** 候选格（横射）对多少辆南下波敌车具备通畅的横向射击线（候选行 = 敌车可达 top-left 行）。 */
function southWaveHorizontalCover(world: World, col: number, row: number): number {
  const tm = world.tileMap
  const grid = tm.grid
  const tanks = world.allTanks
  let cover = 0
  for (let i = 0; i < tanks.length; i++) {
    const e = tanks[i]!
    if (!isSouthboundLowerHalfEnemy(world, e)) continue
    const ec = tankGridCol(e)
    // 2×2 足迹横向不重叠：候选在敌车列左侧 ≥2 列或右侧 ≥2 列。
    if (!(col <= ec - 2 || col >= ec + 2)) continue
    const er = tankGridRow(e)
    if (row < er || row > southWaveMaxDescentRow(world, e)) continue
    const lo = Math.min(col, ec)
    const hi = Math.max(col + 1, ec + 1)
    let blocked = false
    for (let c = lo; c <= hi && !blocked; c++) {
      const t0 = grid[row]![c]!
      if (t0 === 'brick' || t0 === 'steel' || t0 === 'base') {
        blocked = true
        break
      }
      const t1 = grid[row + 1]![c]!
      if (t1 === 'brick' || t1 === 'steel' || t1 === 'base') blocked = true
    }
    if (!blocked) cover += 1
  }
  return cover
}

/**
 * 南下波提前回防的下半区据守格（2×2 左上格）：
 *   ① 横向 shoot（用户口径 2026-12-28 s03-t45 问题1 R3：≥2 南下波不北向 shoot）：下半区格子，
 *      候选行落在南下波敌车沿当前列可达的 top-left 行范围内，与该车列横向不重叠且行 row/row+1
 *      无砖/钢/基地阻挡（敌车沿列下行进入该行即入横向火线）；按「可覆盖南下敌车数最多、其次
 *      步行距离最近」选格；不设北向 shoot fallback；
 *   ② 所有候选均要求 2×2 可通行、不压其它坦克、且不被任一敌车当前炮口火线覆盖。
 * 返回 null = 当前无合格下半区横向据守位。
 */
export function lowerHalfGuardCell(
  world: World,
  player: Tank,
): { col: number; row: number } | null {
  if (!player.alive) return null
  const tm = world.tileMap
  const pCol = tankGridCol(player)
  const pRow = tankGridRow(player)
  const walk = walkDistField(tm, { col: pCol, row: pRow }, GRID * GRID)
  let bestCol = -1
  let bestRow = -1
  let bestCover = 0
  let bestWalk = Infinity
  // ① 横向 shoot 位（优先）。
  for (let row = SOUTH_WAVE_LOWER_HALF_TOP_ROW; row <= GRID - 2; row++) {
    for (let col = 0; col <= GRID - 2; col++) {
      const wd = walk[row * 25 + col]!
      if (wd < 0) continue
      if (!isPassable(tm, col, row, false)) continue
      if (footprintOverlapsOtherTank(world, player, col * CELL, row * CELL, CELL * 2, CELL * 2))
        continue
      const cover = southWaveHorizontalCover(world, col, row)
      if (cover <= 0 || cover < bestCover) continue
      if (cover === bestCover && wd >= bestWalk) continue
      if (laneCoverCountOnBox(world, col * CELL, row * CELL, CELL * 2, CELL * 2) > 0) continue
      bestCover = cover
      bestWalk = wd
      bestCol = col
      bestRow = row
    }
  }
  return bestCol >= 0 ? { col: bestCol, row: bestRow } : null
}

function cellOverlapsTank(col: number, row: number, t: Tank): boolean {
  const tc = tankGridCol(t)
  const tr = tankGridRow(t)
  return Math.abs(col - tc) <= 1 && Math.abs(row - tr) <= 1
}

/**
 * 南下转直击（尚在底行上方、距底行 ≤4 格）的封路格：敌人底行落位列与基地之间的
 * 底行 2×2 站位。优先标准环墙外候选；环墙该侧已空时允许贴空格（g17 西侧 col10,row24）。
 * 返回 2×2 足迹左上角；不适用/找不到返回 null。
 */
export function southApproachBlockCell(
  world: World,
  player: Tank,
  threat: Tank,
): { col: number; row: number } | null {
  return southBlockCellCore(world, player, threat, SOUTH_BOTTOM_WARN_ROWS, false)
}

/**
 * 南下转直击（尚在底行上方任意距离，用户口径 g5 0:15/0:20）的底行封路格：与
 * `southApproachBlockCell` 同几何，但不设 ≤4 格距离门；评分优先靠近基地
 * （`dBase * 2 + walk`），A* 路径随之走靠近基地的一侧。
 */
export function southRushBlockCell(
  world: World,
  player: Tank,
  threat: Tank,
): { col: number; row: number } | null {
  return southBlockCellCore(world, player, threat, GRID, true)
}

function southBlockCellCore(
  world: World,
  player: Tank,
  threat: Tank,
  maxWarnRows: number,
  preferBase: boolean,
): { col: number; row: number } | null {
  if (!threat.alive || threat.allegiance !== 'enemy') return null
  const er = tankGridRow(threat)
  if (er >= GRID - 2) return null
  if (BASE_POS.row - er > maxWarnRows) return null
  // 深南威胁：放开全图封路可达性（远角步行可 >24）。
  const deepStrike =
    maxWarnRows > SOUTH_BOTTOM_WARN_ROWS && southDeepStrikeThreat(world, player, threat)
  if (!downLaneFiringThreat(world, threat) && !deepStrike) return null
  const ec = centerCol(threat)
  const side = ec < BASE_POS.col ? -1 : ec > BASE_POS.col + 1 ? 1 : 0
  if (side === 0) return null
  const eCellCol = tankGridCol(threat)
  const tm = world.tileMap
  // g5-t2500（纵坐标 ≥ 玩家 2 倍的南下威胁）：东北角到基地封路格步行 31 > 旧上限 24
  // ⇒ 曾返回 null；仅此新口径放开全图可达性，既有南线威胁保持 24 旧口径（满池隔离）。
  const walk = walkDistField(
    tm,
    { col: tankGridCol(player), row: tankGridRow(player) },
    deepStrike ? GRID * GRID : 24,
  )
  const coverRow = GRID - 2
  // 先尝试标准候选（避开环墙几何），再退到「环墙该侧已空」的贴基地格。
  for (let pass = 0; pass < 2; pass++) {
    const lo = side < 0 ? eCellCol + 2 : BASE_POS.col + (pass === 0 ? 3 : 2)
    const hi = side < 0 ? BASE_POS.col - (pass === 0 ? 3 : 2) : eCellCol - 2
    let best: { col: number; row: number } | null = null
    let bestScore = Infinity
    for (let col = lo; col <= hi; col++) {
      const row = coverRow
      if (col < 0 || col + 1 >= GRID || row + 1 >= GRID) continue
      if (cellOverlapsTank(col, row, threat)) continue
      if (!isPassable(tm, col, row, false)) continue
      const wd = walk[row * 25 + col]!
      if (wd < 0) continue
      const dBase = Math.abs(col + 1 - BASE_POS.col) + Math.abs(row + 1 - BASE_POS.row)
      // 用户口径 2026-12-19（g5）：回防封路位优先靠近基地的路线；旧 g17 分支保持原评分。
      const score = preferBase ? dBase * 2 + wd : wd + 0.5 * dBase
      if (score < bestScore) {
        bestScore = score
        best = { col, row }
      }
    }
    if (best) return best
  }
  return null
}

/** 玩家子弹向下时，从出生点到碰撞高度之间是否没有砖/钢/基地挡路。 */
function downShotPathClear(world: World, ownX: number, fromY: number, toY: number): boolean {
  const grid = world.tileMap.grid
  const c0 = Math.floor(ownX / CELL)
  const c1 = Math.floor((ownX + BULLET - 1) / CELL)
  const r0 = Math.max(0, Math.floor(fromY / CELL))
  const r1 = Math.min(GRID - 1, Math.floor((toY + BULLET - 1) / CELL))
  for (let r = r0; r <= r1; r++) {
    for (let c = c0; c <= c1; c++) {
      if (c < 0 || c >= GRID) continue
      const t = grid[r]![c]!
      if (t === 'brick' || t === 'steel' || t === 'base') return false
    }
  }
  return true
}

/**
 * 玩家尚在赶往底行、且位于底行敌车列与基地列之间时的开火裁决（g17）。
 *
 * 返回值：
 * 2026-12-26 起（s28-t16 用户口径）：不再做无来袭弹/错过窗口的盲射压制——只针对场上**真实在飞**的
 * 来袭基地弹计算对消；没有可对的弹时返回 `-1`，让控制器保留 cooldown 打真实命中或做真实拦截。
 *
 * 返回值：
 *   `-1` 不适用或无可对消弹（不在南下拦截面/未朝下/已在底行/无来袭弹/来袭弹已错过对消窗口）；
 *   `0`  「本拍开火对消」（对消拍就是本拍 `d=0`）；
 *   `>0` 「等 N 拍再开火」（存在可对消的来袭基地弹，且最佳开火拍在 N 拍后）。
 *
 * 纯查询、零分配；对来袭基地弹用与引擎同口径的逐拍位移求可用碰撞拍。
 */
export function southLaneShotWait(world: World, player: Tank): number {
  if (world.state !== 'playing' || !player.alive) return -1
  if (player.dir !== 'down') return -1
  const pRow = tankGridRow(player)
  if (pRow >= GRID - 2) return -1
  const pCenterCol = centerCol(player)
  // 玩家所在列必须处于底行敌人列与基地列之间。
  let inLane = false
  const tanks = world.allTanks
  for (let i = 0; i < tanks.length; i++) {
    const e = tanks[i]!
    if (!e.alive || e.allegiance !== 'enemy' || (e.spawnTimer ?? 0) > 0) continue
    const er = tankGridRow(e)
    if (er < GRID - 2) {
      if (!downLaneFiringThreat(world, e) || BASE_POS.row - er > SOUTH_BOTTOM_WARN_ROWS) continue
    } else {
      if (!bottomRowLaneThreat(world.tileMap, e, world.frame)) continue
      // 底行横车必须真的朝基地一侧推进（背向基地远离时不触发压制，保留既有转向门）。
      const onLeft = tankGridCol(e) + 1 < BASE_POS.col
      if (onLeft ? e.dir !== 'right' : e.dir !== 'left') continue
    }
    const ec = tankGridCol(e)
    if (ec + 1 < BASE_POS.col) {
      if (pCenterCol > ec + 1 && pCenterCol < BASE_POS.col) inLane = true
    } else if (ec > BASE_POS.col + 1) {
      if (pCenterCol > BASE_POS.col + 1 && pCenterCol < ec) inLane = true
    }
    if (inLane) break
  }
  if (!inLane) return -1

  const bullets = world.bullets
  if (bullets.length === 0) return -1
  const ownX = shotSpawnAtX(player.x, player.w, 'down')
  const bv = player.bulletSpeed > 0.1 ? player.bulletSpeed : 1
  const vy = player.moving && player.dir === 'down' ? Math.max(0, player.speed) : 0
  let haveBullet = false
  let bestWait = Infinity
  for (let i = 0; i < bullets.length; i++) {
    const b = bullets[i]!
    if (!b.alive || b.isPlayer || b.allegiance !== 'enemy') continue
    if (b.dir !== 'left' && b.dir !== 'right') continue
    // 本身能穿透到基地的横向敌弹才值得对消；会被地形/玩家挡住的不用。
    const impact = bulletBaseImpactTicks(world, b)
    if (impact <= 0) continue
    haveBullet = true
    const v = DIR_VECTORS[b.dir]
    if (b.speed <= 0.1) continue
    const maxD = impact - 1
    for (let d = 0; d <= maxD; d++) {
      const fireY = player.y + vy * d
      const spawnY = shotSpawnAtY(fireY, player.h, 'down')
      // 任意未来碰撞拍 t（t >= d+1 且严格早于基地命中拍）。
      for (let t = d + 1; t < impact; t++) {
        const n = t - d
        const ownY = spawnY + bv * n
        const bx = b.x + v.dx * b.speed * t
        const by = b.y + v.dy * b.speed * t
        if (!(ownX < bx + BULLET && ownX + BULLET > bx)) continue
        if (!(ownY < by + BULLET && ownY + BULLET > by)) continue
        if (!downShotPathClear(world, ownX, spawnY, ownY)) break
        if (d < bestWait) bestWait = d
        break
      }
      if (bestWait === 0) return 0
    }
  }
  if (!haveBullet) return -1
  if (bestWait !== Infinity) return bestWait
  // 用户口径 2026-12-26（s28-t16 方案1，覆盖 2026-12-19「否则持续开火压制」）：
  // 上一发来袭弹已越过拦截线（对消窗口错过），或目标敌车冷却未好根本发不出下一发时，
  // 不得返回 0 盲射封锁空耗冷却（弹带驻留仅 ~3 拍，拦不到几十拍后的下一发）；
  // 返回 -1 交回 tryDirectFire（有真实命中才打以击伤敌人）与 applyBaseIntercept（真实拦截）。
  // 远处/冷却未好车的下一发等其真正开火入图（haveBullet）后再在此算 bestWait 截击时机。
  return -1
}

/** 玩家比敌车早到落点的最小拍数余量（避免「刚好同时到」时抢位失败）。 */
const LANDING_DUEL_LEAD_TICKS = 4

/**
 * 南下转直击敌车的「底行落点」（2×2 足迹左上角顶点格，打包 `col + 25*row`）：
 * 敌车朝下、`downLaneFiringThreat` 成立，且它那一列 2 格宽足迹一路到底行无阻挡。
 * 不适用 / 不可达返回 -1。
 */
/** 玩家左上角格到落点格的曼哈顿距离（格）。 */
export function landingCellDist(player: Tank, cell: number): number {
  const lc = cell % 25
  const lr = (cell / 25) | 0
  const pc = Math.floor(player.x / CELL)
  const pr = Math.floor(player.y / CELL)
  return Math.abs(lc - pc) + Math.abs(lr - pr)
}

export function southLandingCell(world: World, t: Tank): number {
  if (!t.alive || t.allegiance !== 'enemy' || t.spawnTimer > 0 || t.dir !== 'down') return -1
  if (!downLaneFiringThreat(world, t)) return -1
  const col = tankGridCol(t)
  const row = tankGridRow(t)
  const bottom = GRID - 2
  if (row >= bottom || col < 0 || col + 1 >= GRID) return -1
  const tm = world.tileMap
  for (let r = row + 1; r <= bottom; r++) {
    if (!isPassable(tm, col, r, false)) return -1
  }
  return col + 25 * bottom
}

/**
 * 底行对枪落点判定（2026-12-19 g36 0:08 用户口径）：
 * 有南下转直击敌车，且玩家**已经在底行**（中心行 ≥ GRID-2）、能比该敌车快进入它的底行落点、
 * 且没有其它 defend target ⇒ 返回该落点（打包 `col + 25*row`）；否则 -1。
 * 优先考察当前目标 `preferred`（HUNT 跟踪车），不满足再扫全场（取玩家最快到位的）。
 * 纯查询、零分配。
 */
export function southLandingDuelCell(world: World, player: Tank, preferred: Tank | null): number {
  if (world.state !== 'playing' || !player.alive) return -1
  if (world.freezeTimer > 0) return -1
  const pCenterRow = Math.floor((player.y + player.h / 2) / CELL)
  if (pCenterRow < GRID - 2) return -1
  const pSpeed = player.speed > 0.1 ? player.speed : 1
  const pTicksOf = (cell: number): number => {
    const lc = cell % 25
    const lr = (cell / 25) | 0
    return (Math.abs(lc * CELL - player.x) + Math.abs(lr * CELL - player.y)) / pSpeed
  }
  const qualifies = (e: Tank): number => {
    if (!e.alive || e.allegiance !== 'enemy' || e.spawnTimer > 0) return -1
    // 判据比开火频率不比 kind（用户口径 2026-12-28）：蹲落点对枪只对「不慢于玩家」的目标做。
    if (!(e.fireCooldown >= player.fireCooldown)) return -1
    const cell = southLandingCell(world, e)
    if (cell < 0) return -1
    // 收紧（2026-12-19）：只处理玩家身边的落点（≤3 格），避免底行远处横穿整张图去对枪。
    if (landingCellDist(player, cell) > 3) return -1
    // 只在南下敌车已接近下半区（中心行 ≥ GRID-10）时才蹲落点；还在地图上半区的车
    // 离底行尚远，提前蹲守会放空其它目标（满池隔离：远车蹲守是负收益主源）。
    if (Math.floor((e.y + e.h / 2) / CELL) < GRID - 10) return -1
    const lr = (cell / 25) | 0
    const eSpeed = e.speed > 0.1 ? e.speed : 1
    const eTicks = Math.max(0, lr * CELL - e.y) / eSpeed
    if (!(pTicksOf(cell) + LANDING_DUEL_LEAD_TICKS < eTicks)) return -1
    if (hasOtherDefendThreat(world, e.id)) return -1
    return cell
  }
  if (preferred) {
    // 收紧（2026-12-19）：只认当前 HUNT 追踪的南下敌车，不为「顺路扫到的」远处敌车
    // 在底行蹲守（会放空主目标与其它威胁）。
    const cell = qualifies(preferred)
    return cell >= 0 ? cell : -1
  }
  let bestCell = -1
  let bestTicks = Infinity
  const tanks = world.allTanks
  for (let i = 0; i < tanks.length; i++) {
    const t = tanks[i]!
    if (t === preferred) continue
    const cell = qualifies(t)
    if (cell < 0) continue
    const ticks = pTicksOf(cell)
    if (ticks < bestTicks) {
      bestTicks = ticks
      bestCell = cell
    }
  }
  return bestCell
}

// 兼容重导出：原 `south-lane.ts` 的直击规则实现已移到 `goals/south-strike.ts`。
export {
  SOUTH_BOTTOM_WARN_ROWS,
  southBottomApproachThreat,
  southBrickBreachStrike,
  southCanChaseColumn,
  southDashActive,
  southDashCondition,
  southDeepPriorityThreat,
  southDeepStrikeThreat,
  southDoubleBelow,
  southNearBottomStrike,
  southQuickChaseActive,
  southQuickColumnEnemy,
  southReturnTarget,
  southReturnThreat,
  southReturnUrgent,
  southReturnWorthy,
  southRowsToBottom,
  southStrikeTarget,
  southStrikeThreat,
  southUrgentStrikeTarget,
  southUrgentThreat,
} from './south-strike'
