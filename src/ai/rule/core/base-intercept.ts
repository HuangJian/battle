/**
 * base-intercept.ts — 在飞敌弹「直击基地」的纯几何与拦截计划（2026-12-19，g89 录像）。
 *
 * 用户口径（2026-12-19）：
 *   · 直击基地的炮弹**不能躲闪、不要提前规避**；
 *   · 应提前移动到炮弹的前进路线上开枪对消；来不及对消就用身体硬扛。
 *
 * 判定与引擎 `SimulationCombat.updateBullets` 同口径（只读 World、纯函数、无 RNG）：
 *   · 敌弹按 `b.dir` / `b.speed` 逐拍推进，先判越界，再判地形（含环墙保护格、6px 弹丸矩形）；
 *   · 只有**地形上真能打到 base 格**（中途没有砖/钢/环墙挡）的敌弹才算直击基地；
 *   · 拦截格必须能赶在子弹到达前落位（`arrival <= tick`），且子弹命中拍严格早于基地命中拍
 *     （引擎先判地形再判坦克：同一拍命中基地时车身挡不住）。
 *
 * 本模块只算几何，不做决策；`survival/base-intercept.ts` 与 `exec/controller.ts` 分别用它
 * 生成移动提案与「转向对消开火」。
 */
import {
  BASE_POS,
  BULLET,
  CELL,
  DIR_VECTORS,
  FIELD,
  GRID,
  type Direction,
} from '../../../constants'
import type { Bullet, Tank } from '../../../types'
import type { World } from '../../../game/World'
import { isPassable } from '../../../utils/grid-search'
import { isBaseRingCell } from '../../../utils/base-ring'
import { OPPOSITE } from '../contracts/tuning'
import { pixelMoveBlocked } from './grid'

/** 拦截候选格的搜索半径（曼哈顿格数，围绕玩家当前左上角格）。 */
export const BASE_INTERCEPT_MAX_CELLS = 8

/** 玩家子弹出生点相对坦克左上角的轴偏移：`w/2 - BULLET/2` = 16 - 3 = 13。 */
const SHOT_SPAWN_OFFSET = CELL - BULLET / 2

export interface BaseInterceptPlan {
  /** 本次要拦截的来袭敌弹（world.bullets 里的原对象）。 */
  bullet: Bullet
  /** 不受阻时命中基地的拍数（>=1）。 */
  impactTick: number
  /** 玩家应朝向的射击方向（来袭弹方向的反向）。 */
  faceDir: Direction
  /** 当前车身是否已经会挡在子弹前面（0 = 否；值为首次重叠拍）。 */
  blockTick: number
  /** 拦截目标格（2×2 足迹左上角）。 */
  targetCol: number
  targetRow: number
  /** 子弹到达目标足迹的拍（严格早于 impactTick）。 */
  targetTick: number
  /** 目标格上玩家弹带与来袭弹带重叠 ⇒ 到位后可开枪对消。 */
  targetAligned: boolean
  /** 当前像素位置已与来袭弹带对齐（可立即开枪对消）。 */
  alignedNow: boolean
  /** 已在目标位置（含「就地保持压线」）。 */
  arrived: boolean
  /** 子弹中心沿轴仍在玩家前方（朝向玩家飞来）。 */
  bulletAhead: boolean
  /**
   * 像素级对齐切入（hard-s28-l1 t1710）：来不及到整格对齐位时，沿来袭弹垂直轴滑到
   * 两弹带真正重叠的最近像素点，到点再由控制器转向开火对消。
   */
  pixelAlign: boolean
  /** 像素对齐落点（玩家左上角，仅 pixelAlign 时有效；另一轴保持不动）。 */
  pixelX: number
  pixelY: number
}

/**
 * 单拍地形结果（与引擎 bulletHitsTerrain 的返回口径对应）：
 *   0 = 穿过；1 = 被砖/钢/环墙挡下（子弹消失）；2 = 命中基地格（先于坦克判定）。
 */
function bulletTerrainAt(world: World, bx: number, by: number, dir: Direction): 0 | 1 | 2 {
  const grid = world.tileMap.grid
  const c0 = Math.floor(bx / CELL)
  const r0 = Math.floor(by / CELL)
  const c1 = Math.floor((bx + BULLET - 1) / CELL)
  const r1 = Math.floor((by + BULLET - 1) / CELL)
  // 环墙保护格优先：引擎在 bullets ↔ base 同拍重叠时先毁环墙并停弹。
  if (world.tileMap.hasBase()) {
    const v = DIR_VECTORS[dir]
    const rowStep = v.dy < 0 ? -1 : 1
    const colStep = v.dx < 0 ? -1 : 1
    const rowStart = v.dy < 0 ? r1 : r0
    const rowEnd = v.dy < 0 ? r0 : r1
    const colStart = v.dx < 0 ? c1 : c0
    const colEnd = v.dx < 0 ? c0 : c1
    for (let r = rowStart; v.dy < 0 ? r >= rowEnd : r <= rowEnd; r += rowStep) {
      const row = r >= 0 && r < GRID ? grid[r] : null
      for (let c = colStart; v.dx < 0 ? c >= colEnd : c <= colEnd; c += colStep) {
        if (!isBaseRingCell(c, r)) continue
        const type = row && c >= 0 && c < GRID ? row[c] : 'steel'
        if (type === 'brick' || type === 'steel') return 1
      }
    }
  }
  let hit = false
  for (let r = r0; r <= r1; r++) {
    const row = r >= 0 && r < GRID ? grid[r] : null
    for (let c = c0; c <= c1; c++) {
      const type = row && c >= 0 && c < GRID ? row[c] : 'steel'
      if (type === 'empty') continue
      if (type === 'base') return 2
      if (type === 'brick' || type === 'steel') hit = true
    }
  }
  return hit ? 1 : 0
}

/** 快速否证：这颗弹的弹带是否在基地列/行的轴线上、且方向指向基地。 */
function bulletAimedAtBaseBand(world: World, b: Bullet): boolean {
  if (!world.tileMap.hasBase()) return false
  const v = DIR_VECTORS[b.dir]
  if (v.dx === 0 && v.dy === 0) return false
  const baseC0 = BASE_POS.col
  const baseC1 = BASE_POS.col + 1
  const baseR0 = BASE_POS.row
  const baseR1 = BASE_POS.row + 1
  if (v.dx !== 0) {
    const r0 = Math.floor(b.y / CELL)
    const r1 = Math.floor((b.y + BULLET - 1) / CELL)
    if (r1 < baseR0 || r0 > baseR1) return false
    if (v.dx > 0 ? b.x >= (baseC1 + 1) * CELL : b.x + BULLET <= baseC0 * CELL) return false
    return true
  }
  const c0 = Math.floor(b.x / CELL)
  const c1 = Math.floor((b.x + BULLET - 1) / CELL)
  if (c1 < baseC0 || c0 > baseC1) return false
  if (v.dy > 0 ? b.y >= (baseR1 + 1) * CELL : b.y + BULLET <= baseR0 * CELL) return false
  return true
}

/**
 * 这颗敌弹若无人阻挡，将在第几拍命中基地（1 拍起）；不会命中基地返回 0。
 * 中途遇到砖/钢（含环墙保护格）或出界即返回 0。
 */
export function bulletBaseImpactTicks(world: World, b: Bullet): number {
  if (!bulletAimedAtBaseBand(world, b)) return 0
  const v = DIR_VECTORS[b.dir]
  const speed = b.speed > 0.1 ? b.speed : 1
  let x = b.x
  let y = b.y
  for (let t = 1; t <= 512; t++) {
    x += v.dx * speed
    y += v.dy * speed
    if (x < 0 || x > FIELD || y < 0 || y > FIELD) return 0
    const res = bulletTerrainAt(world, x, y, b.dir)
    if (res === 2) return t
    if (res === 1) return 0
  }
  return 0
}

/** 这颗在飞敌弹是否直击基地（地形上能打到 base 格）。 */
export function isBaseBoundBullet(world: World, b: Bullet): boolean {
  if (!b.alive || b.isPlayer || b.allegiance !== 'enemy') return false
  return bulletBaseImpactTicks(world, b) > 0
}

/**
 * 直飞的子弹（方向/速度恒定，且在此之前地形无阻挡）第几拍首次与静态矩形重叠。
 * 只统计严格早于 `impactTick` 的拍（引擎先判地形再判坦克）；重叠不到返回 0。
 */
function bulletReachesBoxTick(
  b: Bullet,
  impactTick: number,
  x: number,
  y: number,
  w: number,
  h: number,
): number {
  const v = DIR_VECTORS[b.dir]
  const speed = b.speed > 0.1 ? b.speed : 1
  const vertical = v.dx === 0
  if (vertical) {
    if (!(b.x < x + w && b.x + BULLET > x)) return 0
  } else {
    if (!(b.y < y + h && b.y + BULLET > y)) return 0
  }
  const lo = vertical ? y : x
  const hi = lo + (vertical ? h : w)
  const p0 = vertical ? b.y : b.x
  const dv = vertical ? v.dy : v.dx
  let tMin: number
  let tMax: number
  if (dv > 0) {
    tMin = Math.floor((lo - BULLET - p0) / speed + 1e-9) + 1
    tMax = Math.ceil((hi - p0) / speed - 1e-9) - 1
  } else {
    tMin = Math.floor((p0 - hi) / speed + 1e-9) + 1
    tMax = Math.ceil((p0 + BULLET - lo) / speed - 1e-9) - 1
  }
  if (tMin < 1) tMin = 1
  const cap = impactTick - 1
  if (tMax > cap) tMax = cap
  return tMin <= tMax ? tMin : 0
}

function shootAlignedAt(b: Bullet, x: number, y: number): boolean {
  const vertical = b.dir === 'up' || b.dir === 'down'
  // 弹蒂对齐需留裕量（≥半个弹宽）：只擦到 0.5px 的对齐在飞行中会被轴吸离带。
  const tol = BULLET * 0.5
  if (vertical) return Math.abs(x + SHOT_SPAWN_OFFSET - b.x) < tol
  return Math.abs(y + SHOT_SPAWN_OFFSET - b.y) < tol
}

/** 像素对齐判定的最小弹带重叠量（px）：引擎 AABB 要求严格 >0，留一点浮点余量。 */
const PIXEL_ALIGN_MIN_OVERLAP = 0.2

/** 玩家子弹带与来袭敌弹在轴上的实际重叠宽度（px，<=0 = 不重叠、撞不上）。 */
function shotBandOverlapPx(b: Bullet, x: number, y: number, faceDir: Direction): number {
  const vertical = b.dir === 'up' || b.dir === 'down'
  if (vertical) {
    if (faceDir !== 'up' && faceDir !== 'down') return 0
    const lo = x + SHOT_SPAWN_OFFSET
    return Math.min(lo + BULLET, b.x + BULLET) - Math.max(lo, b.x)
  }
  if (faceDir !== 'left' && faceDir !== 'right') return 0
  const lo = y + SHOT_SPAWN_OFFSET
  return Math.min(lo + BULLET, b.y + BULLET) - Math.max(lo, b.y)
}

/**
 * 像素级对齐计划：玩家已在来袭弹车身路径上（onPath）但还没到整格对齐位时，
 * 计算沿垂直轴滑到最近「弹带重叠 ≥ PIXEL_ALIGN_MIN_OVERLAP」像素点的方向/落点，
 * 以及是否赶得上在命中前一拍开火对消（引擎命中拍先判坦克再判弹弹碰撞，必须早一拍）。
 * 只读 World、零分配；冰面仅在已朝该方向全速滑行时启用（避免把加速估成瞬时）。
 */
function pixelAlignPlan(
  world: World,
  player: Tank,
  b: Bullet,
  blockTick: number,
): { dir: Direction; x: number; y: number } | null {
  if (blockTick < 3) return null
  const vertical = b.dir === 'up' || b.dir === 'down'
  const p = vertical ? player.x : player.y
  const bpos = vertical ? b.x : b.y
  // 两弹带重叠区间：p + OFF < bpos + BULLET 且 p + OFF + BULLET > bpos。
  const lower = bpos - (SHOT_SPAWN_OFFSET + BULLET) + PIXEL_ALIGN_MIN_OVERLAP
  const upper = bpos + BULLET - SHOT_SPAWN_OFFSET - PIXEL_ALIGN_MIN_OVERLAP
  let dir: Direction
  let target: number
  if (p <= lower) {
    dir = vertical ? 'right' : 'down'
    target = lower
  } else if (p >= upper) {
    dir = vertical ? 'left' : 'up'
    target = upper
  } else {
    return null
  }
  const speed = Math.max(0.5, player.speed)
  if (world.isTankOnIce(player)) {
    if (player.dir !== dir) return null
    const vAlong = vertical
      ? dir === 'right'
        ? player.vx
        : -player.vx
      : dir === 'down'
        ? player.vy
        : -player.vy
    if (vAlong < speed * 0.8) return null
  }
  const dist = Math.abs(target - p)
  // 走 N 拍后最早下一拍（N+1）能开火；必须严格早于命中拍 blockTick。
  if (Math.ceil(dist / speed) > blockTick - 2) return null
  if (pixelMoveBlocked(world, player, dir, dist + speed)) return null
  return {
    dir,
    x: vertical ? target : player.x,
    y: vertical ? player.y : target,
  }
}

function cellShootAligned(b: Bullet, col: number, row: number): boolean {
  return shootAlignedAt(b, col * CELL, row * CELL)
}

/**
 * 计算本拍拦截计划：挑一颗「现在能拦截/已在拦住」的最紧急直击基地敌弹。
 * 没有任何直击基地弹、或全部赶不上/够不着时返回 null（零分配返回）。
 */
export function planBaseIntercept(world: World, player: Tank): BaseInterceptPlan | null {
  if (world.state !== 'playing' || !player.alive) return null
  const bullets = world.bullets
  if (bullets.length === 0) return null
  const speed = Math.max(0.5, player.speed)
  const arriveTol = Math.max(1.5, speed * 1.2)
  const curCol = Math.floor(player.x / CELL)
  const curRow = Math.floor(player.y / CELL)
  const pCx = player.x + player.w / 2
  const pCy = player.y + player.h / 2

  let found = false
  let bestImpact = Infinity
  let bestBullet: Bullet | null = null
  let bestFace: Direction = 'up'
  let bestBlockTick = 0
  let bestTargetCol = 0
  let bestTargetRow = 0
  let bestTargetTick = 0
  let bestTargetAligned = false
  let bestAlignedNow = false
  let bestArrived = false
  let bestAhead = false
  let bestPixelAlign = false
  let bestPixelX = 0
  let bestPixelY = 0

  for (let i = 0; i < bullets.length; i++) {
    const b = bullets[i]!
    if (!b.alive || b.isPlayer || b.allegiance !== 'enemy') continue
    const impact = bulletBaseImpactTicks(world, b)
    if (impact <= 0) continue
    if (found && impact > bestImpact) continue
    const bCx = b.x + BULLET / 2
    const bCy = b.y + BULLET / 2
    const ahead =
      b.dir === 'down'
        ? pCy > bCy
        : b.dir === 'up'
          ? pCy < bCy
          : b.dir === 'right'
            ? pCx > bCx
            : pCx < bCx
    const faceDir = OPPOSITE[b.dir]
    const blockTick = bulletReachesBoxTick(b, impact, player.x, player.y, player.w, player.h)
    const onPath = blockTick > 0
    const bandNow =
      onPath && shotBandOverlapPx(b, player.x, player.y, faceDir) >= PIXEL_ALIGN_MIN_OVERLAP
    const alignedNow = shootAlignedAt(b, player.x, player.y) || bandNow

    // 已压线且已对齐：直接原地保持 + 控制器开火对消。
    if (onPath && alignedNow) {
      if (!found || impact < bestImpact) {
        found = true
        bestImpact = impact
        bestBullet = b
        bestFace = OPPOSITE[b.dir]
        bestBlockTick = blockTick
        bestTargetCol = curCol
        bestTargetRow = curRow
        bestTargetTick = blockTick
        bestTargetAligned = true
        bestAlignedNow = true
        bestArrived = true
        bestAhead = ahead
      }
      continue
    }

    // 枚举玩家附近可拦截格：优先「对齐可开枪对消」格，其次「车身可压线」格。
    let bestAlignCol = -1
    let bestAlignRow = -1
    let bestAlignTick = 0
    let bestAlignScore = Infinity
    let bestBlockCol = -1
    let bestBlockRow = -1
    let bestBlockTickCand = 0
    let bestBlockScore = Infinity
    for (let dr = -BASE_INTERCEPT_MAX_CELLS; dr <= BASE_INTERCEPT_MAX_CELLS; dr++) {
      for (let dc = -BASE_INTERCEPT_MAX_CELLS; dc <= BASE_INTERCEPT_MAX_CELLS; dc++) {
        if (Math.abs(dc) + Math.abs(dr) > BASE_INTERCEPT_MAX_CELLS) continue
        const col = curCol + dc
        const row = curRow + dr
        if (col < 0 || row < 0 || col + 1 >= GRID || row + 1 >= GRID) continue
        if (!isPassable(world.tileMap, col, row, false)) continue
        const tick = bulletReachesBoxTick(b, impact, col * CELL, row * CELL, CELL * 2, CELL * 2)
        if (tick <= 0) continue
        const px = Math.abs(col * CELL - player.x) + Math.abs(row * CELL - player.y)
        const arrival = Math.ceil(px / speed) + 1
        if (arrival > tick) continue
        const alignedCell = cellShootAligned(b, col, row)
        const score = px + Math.abs(dc) * 0.01 + Math.abs(dr) * 0.0001
        if (alignedCell) {
          if (score < bestAlignScore) {
            bestAlignScore = score
            bestAlignCol = col
            bestAlignRow = row
            bestAlignTick = tick
          }
        }
        if (score < bestBlockScore) {
          bestBlockScore = score
          bestBlockCol = col
          bestBlockRow = row
          bestBlockTickCand = tick
        }
      }
    }

    let targetCol
    let targetRow
    let targetTick
    let targetAligned
    let arrived
    let pixelAlign = false
    let pixelX = 0
    let pixelY = 0
    if (bestAlignCol >= 0) {
      targetCol = bestAlignCol
      targetRow = bestAlignRow
      targetTick = bestAlignTick
      targetAligned = true
      arrived =
        Math.abs(targetCol * CELL - player.x) <= arriveTol &&
        Math.abs(targetRow * CELL - player.y) <= arriveTol
    } else if (onPath) {
      // 已经压线但还没对齐：能在命中前滑到像素重叠点就对枪对消，否则保持当前压线位置硬扛。
      const pixel = pixelAlignPlan(world, player, b, blockTick)
      if (pixel) {
        targetCol = curCol
        targetRow = curRow
        targetTick = blockTick
        targetAligned = true
        arrived = false
        pixelAlign = true
        pixelX = pixel.x
        pixelY = pixel.y
      } else {
        targetCol = curCol
        targetRow = curRow
        targetTick = blockTick
        targetAligned = false
        arrived = true
      }
    } else if (bestBlockCol >= 0) {
      targetCol = bestBlockCol
      targetRow = bestBlockRow
      targetTick = bestBlockTickCand
      targetAligned = false
      arrived =
        Math.abs(targetCol * CELL - player.x) <= arriveTol &&
        Math.abs(targetRow * CELL - player.y) <= arriveTol
    } else {
      continue
    }

    if (!found || impact < bestImpact) {
      found = true
      bestImpact = impact
      bestBullet = b
      bestFace = OPPOSITE[b.dir]
      bestBlockTick = blockTick
      bestTargetCol = targetCol
      bestTargetRow = targetRow
      bestTargetTick = targetTick
      bestTargetAligned = targetAligned
      bestAlignedNow = alignedNow
      bestArrived = arrived
      bestAhead = ahead
      bestPixelAlign = pixelAlign
      bestPixelX = pixelX
      bestPixelY = pixelY
    }
  }
  if (!found || !bestBullet) return null
  return {
    bullet: bestBullet,
    impactTick: bestImpact,
    faceDir: bestFace,
    blockTick: bestBlockTick,
    targetCol: bestTargetCol,
    targetRow: bestTargetRow,
    targetTick: bestTargetTick,
    targetAligned: bestTargetAligned,
    alignedNow: bestAlignedNow,
    arrived: bestArrived,
    bulletAhead: bestAhead,
    pixelAlign: bestPixelAlign,
    pixelX: bestPixelX,
    pixelY: bestPixelY,
  }
}
