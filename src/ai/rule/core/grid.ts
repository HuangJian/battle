/**
 * grid.ts — 格子/像素几何闸门（纯函数，只读 `world.tileMap` 与坦克矩形）。
 *
 * 2×2 足迹的判法一律按**像素矩形**而不是「格中心 ±1」：移动轴上是非对齐的
 * （x=176.9 实占 176.9..208.9，横跨 3 列），按格子判会漏掉第三列 ⇒ 顶墙却算 free。
 */
import { BULLET, CELL, GRID } from '../../../constants'
import type { World } from '../../../game/World'
import type { Tank } from '../../../types'
import type { Cell } from '../../../utils/pathfind'
import { DIR_DX, DIR_DY, dirIdx } from '../../../utils/direction'
import { shotSpawnAtX, shotSpawnAtY, shotSpawnXAtDir, shotSpawnYAtDir } from './shot-model'
import { isBaseRingCell } from '../../../utils/base-ring'
import {
  canBreakSteel,
  isCarveableCell,
  isProtectedBrickCell,
  isProtectedSteelCell,
} from './breakable'
import { SlotMemo, SlotMemo8 } from './memo'

/** 玩家是否处于护盾期（`shieldTimer` 毫秒；>0 时敌方子弹被弹开、不掉血）。 */
export function isShielded(t: Tank | null | undefined): boolean {
  return !!t && (t.shieldTimer ?? 0) > 0
}

/** 坦克左上角所在格（top-left 口径，与 `utils/pathfind` 的 `Cell` 一致）。 */
export function tankCell(t: Tank): Cell {
  return { col: (t.x / CELL) | 0, row: (t.y / CELL) | 0 }
}

/** 中心格（与标签 extractor 的 `cellOf(x,y,w,h)` 同口径）。 */
export function centerCell(t: Tank): Cell {
  return {
    col: Math.floor((t.x + t.w / 2) / CELL),
    row: Math.floor((t.y + t.h / 2) / CELL),
  }
}

/** 坦克左上角所在列（标量口径，免对象分配；与 `Math.floor(x / CELL)` 同式）。 */
export function tankGridCol(t: Tank): number {
  return Math.floor(t.x / CELL)
}

/** 坦克左上角所在行（标量口径，免对象分配；与 `Math.floor(y / CELL)` 同式）。 */
export function tankGridRow(t: Tank): number {
  return Math.floor(t.y / CELL)
}

/** 中心格列（免 {col,row} 分配的标量口径）。 */
export function centerCol(t: Tank): number {
  return Math.floor((t.x + t.w / 2) / CELL)
}

/** 中心格行（免 {col,row} 分配的标量口径）。 */
export function centerRow(t: Tank): number {
  return Math.floor((t.y + t.h / 2) / CELL)
}

/** matchKey 里的 cell26（row*26+col，26 网格）→ 中心格。 */
export function decodeCell26(cell26: number): Cell {
  const col = cell26 % 26
  return { col, row: (cell26 / 26) | 0 }
}

export function isBrick(world: World, row: number, col: number): boolean {
  if (row < 0 || row >= 26 || col < 0 || col >= 26) return false
  return world.tileMap.grid[row]![col] === 'brick'
}

/**
 * 地形是否挡坦克。船期（`boatTimer > 0`）可以压水面 —— 与引擎
 * `rectHitsTerrain(x, y, w, h, ignoreWater = canTankTraverseWater(tank))` 同口径。
 * 不认船期会让「起点就在水上」的片段直接判不可达（2026-12-10 pickup g86/g90：2/550）。
 */
function blocksTank(tile: string, canBoat: boolean): boolean {
  if (tile === 'steel' || tile === 'base') return true
  return tile === 'water' && !canBoat
}

/** 与引擎 `SimulationCombat` 的 `snap(v, CELL)` 同式（四舍五入到 16 的倍数）。 */
function snapCell(v: number): number {
  return Math.round(v / CELL) * CELL
}

/**
 * 朝 `dir` 转向/移动后，引擎 `updateMovement` 会 snap 的垂直轴坐标（单轴标量，避免热路径分配）。
 * 转弯前判断「转向后的火线/障碍」必须用这对坐标，不能用转向前的车身中心或炮口位置。
 */
export function snappedDirX(player: Tank, dir: 'up' | 'down' | 'left' | 'right'): number {
  return dir === 'up' || dir === 'down' ? snapCell(player.x) : player.x
}

export function snappedDirY(player: Tank, dir: 'up' | 'down' | 'left' | 'right'): number {
  return dir === 'left' || dir === 'right' ? snapCell(player.y) : player.y
}

/**
 * 引擎在尝试移动前会把**垂直于行进轴**的坐标 snap 到 16 的倍数
 * （`SimulationCombat.updateMovement`：`if (axis === 'x') tank.y = snap(tank.y, CELL) else tank.x = snap(tank.x, CELL)`），
 * 再按 snap 后的矩形做地形判定。
 *
 * 执行器的足迹判定必须同口径 —— 否则「差 1px 没对齐」会被误判成不可走：
 * g61-k07 实测 x=97.05 时向上整格探测压到第 3 列水 ⇒ 判 hard ⇒ 原地振荡 15 次，
 * 而引擎会先把 x 收成 96 再走，那一步其实是通的（人类同局 x=96.00 直接拐上）。
 */
function snapPerp(player: Tank, dir: 'up' | 'down' | 'left' | 'right'): { x: number; y: number } {
  const vertical = dir === 'up' || dir === 'down'
  return vertical ? { x: snapCell(player.x), y: player.y } : { x: player.x, y: snapCell(player.y) }
}

/**
 * 朝 dir 迈一步后，2×2 足迹是否会压到硬障碍（钢/水/基地/越界）。
 * 返回 `brick` = 可以靠开火凿开；`free` = 直接可走；`hard` = 这一步物理不成立。
 */
export function stepStatus(
  world: World,
  player: Tank,
  dir: 'up' | 'down' | 'left' | 'right',
): 'free' | 'brick' | 'hard' {
  const dc = dir === 'left' ? -1 : dir === 'right' ? 1 : 0
  const dr = dir === 'up' ? -1 : dir === 'down' ? 1 : 0
  const s = snapPerp(player, dir)
  const canBoat = (player.boatTimer ?? 0) > 0
  const nx = s.x + dc * CELL
  const ny = s.y + dr * CELL
  const c0 = Math.floor(nx / CELL)
  const c1 = Math.floor((nx + player.w - 1) / CELL)
  const r0 = Math.floor(ny / CELL)
  const r1 = Math.floor((ny + player.h - 1) / CELL)
  let brick = false
  for (let r = r0; r <= r1; r++) {
    for (let c = c0; c <= c1; c++) {
      if (r < 0 || r >= 26 || c < 0 || c >= 26) return 'hard'
      const tile = world.tileMap.grid[r]![c]!
      if (tile === 'brick') {
        if (isProtectedBrickCell(world, c, r, player)) return 'hard'
        brick = true
        continue
      }
      if (tile === 'steel') {
        if (!canBreakSteel(player) || isProtectedSteelCell(world, c, r)) return 'hard'
        brick = true
        continue
      }
      if (blocksTank(tile, canBoat)) return 'hard'
    }
  }
  return brick ? 'brick' : 'free'
}

/** 假设坦克在 (x,y)，朝 dir 迈一格是否不会压到硬障碍（用于枚举对齐窗口）。 */
export function stepFreeAt(
  world: World,
  player: Tank,
  x: number,
  y: number,
  dir: 'up' | 'down' | 'left' | 'right',
): boolean {
  const dc = dir === 'left' ? -1 : dir === 'right' ? 1 : 0
  const dr = dir === 'up' ? -1 : dir === 'down' ? 1 : 0
  const canBoat = (player.boatTimer ?? 0) > 0
  const nx = x + dc * CELL
  const ny = y + dr * CELL
  const c0 = Math.floor(nx / CELL)
  const c1 = Math.floor((nx + player.w - 1) / CELL)
  const r0 = Math.floor(ny / CELL)
  const r1 = Math.floor((ny + player.h - 1) / CELL)
  for (let r = r0; r <= r1; r++) {
    for (let c = c0; c <= c1; c++) {
      if (r < 0 || r >= 26 || c < 0 || c >= 26) return false
      const tile = world.tileMap.grid[r]![c]!
      if (blocksTank(tile, canBoat)) return false
    }
  }
  return true
}

/** 朝 dir 只挪几像素时，足迹是否会压到硬障碍（整格探测之外的微调通道）。 */
export function pixelStepBlocked(
  world: World,
  player: Tank,
  dir: 'up' | 'down' | 'left' | 'right',
  px = 2,
): boolean {
  const dc = dir === 'left' ? -1 : dir === 'right' ? 1 : 0
  const dr = dir === 'up' ? -1 : dir === 'down' ? 1 : 0
  const s = snapPerp(player, dir)
  const canBoat = (player.boatTimer ?? 0) > 0
  const nx = s.x + dc * px
  const ny = s.y + dr * px
  const c0 = Math.floor(nx / CELL)
  const c1 = Math.floor((nx + player.w - 1) / CELL)
  const r0 = Math.floor(ny / CELL)
  const r1 = Math.floor((ny + player.h - 1) / CELL)
  for (let r = r0; r <= r1; r++) {
    for (let c = c0; c <= c1; c++) {
      if (r < 0 || r >= 26 || c < 0 || c >= 26) return true
      const tile = world.tileMap.grid[r]![c]!
      if (blocksTank(tile, canBoat)) return true
    }
  }
  return false
}

/**
 * 朝 dir 只挪 `px` 像素时的**物理阻挡**判定：与 `pixelStepBlocked`（只算钢/水/基地硬障碍，
 * 允许砖后凿路微调）不同，这里把**砖也算阻挡** —— 坦克不先把砖打掉就挪不进砖里。
 * 供「必须真挪出几像素才能脱离弹带」的躲避/切出物理判定用。
 */
export function pixelMoveBlocked(
  world: World,
  player: Tank,
  dir: 'up' | 'down' | 'left' | 'right',
  px = 2,
): boolean {
  const dc = dir === 'left' ? -1 : dir === 'right' ? 1 : 0
  const dr = dir === 'up' ? -1 : dir === 'down' ? 1 : 0
  const s = snapPerp(player, dir)
  const canBoat = (player.boatTimer ?? 0) > 0
  const nx = s.x + dc * px
  const ny = s.y + dr * px
  const c0 = Math.floor(nx / CELL)
  const c1 = Math.floor((nx + player.w - 1) / CELL)
  const r0 = Math.floor(ny / CELL)
  const r1 = Math.floor((ny + player.h - 1) / CELL)
  for (let r = r0; r <= r1; r++) {
    for (let c = c0; c <= c1; c++) {
      if (r < 0 || r >= 26 || c < 0 || c >= 26) return true
      const tile = world.tileMap.grid[r]![c]!
      if (tile === 'brick' || blocksTank(tile, canBoat)) return true
    }
  }
  return false
}

/** 前缘（坦克像素矩形之外、朝 dir 的那一条边）是否有砖。 */
export function frontIsBrick(
  world: World,
  player: Tank,
  dir: 'up' | 'down' | 'left' | 'right',
): boolean {
  const dc = dir === 'left' ? -1 : dir === 'right' ? 1 : 0
  const dr = dir === 'up' ? -1 : dir === 'down' ? 1 : 0
  if (dr !== 0) {
    const r = Math.floor((player.y + player.h - 1) / CELL) + (dr > 0 ? 1 : 0)
    if (dr < 0) {
      const ru = Math.floor(player.y / CELL) - 1
      for (
        let c = Math.floor(player.x / CELL);
        c <= Math.floor((player.x + player.w - 1) / CELL);
        c++
      ) {
        if (isCarveableCell(world, player, c, ru)) return true
      }
      return false
    }
    for (
      let c = Math.floor(player.x / CELL);
      c <= Math.floor((player.x + player.w - 1) / CELL);
      c++
    ) {
      if (isCarveableCell(world, player, c, r)) return true
    }
    return false
  }
  const c = Math.floor((player.x + player.w - 1) / CELL) + (dc > 0 ? 1 : 0)
  if (dc < 0) {
    const cl = Math.floor(player.x / CELL) - 1
    for (
      let r = Math.floor(player.y / CELL);
      r <= Math.floor((player.y + player.h - 1) / CELL);
      r++
    ) {
      if (isCarveableCell(world, player, cl, r)) return true
    }
    return false
  }
  for (
    let r = Math.floor(player.y / CELL);
    r <= Math.floor((player.y + player.h - 1) / CELL);
    r++
  ) {
    if (isCarveableCell(world, player, c, r)) return true
  }
  return false
}

/**
 * 朝 dir 开火时子弹覆盖的「前缘」几何（像素口径，与引擎 `SimulationCombat.updateFire` 同式）。
 *
 * 2026-12-13（x202 g18）：拆砖旧版按整数格推「中线 = cell.row+1」，但引擎子弹只有 6px、
 * 从车身前缘射出（`by = y + h/2 - BULLET/2`）：车停在 y=272 时子弹覆盖 row 17 与 row 18
 * 两行 ⇒ 一发就能打掉 (5,17)，旧版却判「中线（row 18）没有砖」去横移。横移 1px 又翻格坐标
 * ⇒ A* 换出反向首步 ⇒ 路径与凿墙互拉 200+ 拍 0 发。
 */
interface FireFront {
  /** 竖走（上/下）时子弹沿列飞。 */
  vertical: boolean
  /** 前缘那一行/列（子弹进入的第一格）。 */
  front: number
  /** 垂直轴上子弹覆盖的首格。 */
  band0: number
  /** 垂直轴上子弹覆盖的末格（6px 可能跨两格）。 */
  band1: number
}

export function fireFront(player: Tank, dir: 'up' | 'down' | 'left' | 'right'): FireFront {
  const di = dirIdx(dir)
  const dx = DIR_DX[di]!
  const dy = DIR_DY[di]!
  if (dy !== 0) {
    const bx = shotSpawnAtX(player.x, player.w, dir)
    return {
      vertical: true,
      front:
        dy > 0 ? Math.floor((player.y + player.h - 1) / CELL) + 1 : Math.floor(player.y / CELL) - 1,
      band0: Math.floor(bx / CELL),
      band1: Math.floor((bx + BULLET - 1) / CELL),
    }
  }
  const by = shotSpawnAtY(player.y, player.h, dir)
  return {
    vertical: false,
    front:
      dx > 0 ? Math.floor((player.x + player.w - 1) / CELL) + 1 : Math.floor(player.x / CELL) - 1,
    band0: Math.floor(by / CELL),
    band1: Math.floor((by + BULLET - 1) / CELL),
  }
}

/**
 * 朝 dir 的射线先命中自家基地 ⇒ 不开火（硬约束；v1 的开火面几乎打不响，属纵深防御）。
 *
 * 2026-12-12 修几何：按**弹丸矩形**（`bulletStart`，6px 宽）扫格，而不是顶格那一行/列。
 * 玩家顶格 (7,23)、朝右时子弹中心 y=381..386 跨 row 23/24，基地在 row 24 —— 旧版只扫
 * row 23 判成「不朝基地」，于是自己把家打掉（auto-goal 174 段 g22/g80 的 `BASE(player)`）。
 */
/** 基地射线地形判定 memo（P10 性能）：键 = tileMap + revision + 炮口像素 + 方向 + 冰期。 */
const _baseLineMemo = new SlotMemo<number>(256, 4)

function baseLineTerrain(
  world: World,
  bx: number,
  by: number,
  dx: number,
  dy: number,
  c0: number,
  r0: number,
  c1: number,
  r1: number,
  frozen: boolean,
): number {
  const tm = world.tileMap
  const dc = dy !== 0 ? (dy < 0 ? 0 : 1) : dx < 0 ? 2 : 3
  const fz = frozen ? 1 : 0
  const slot = (c0 * 31 + r0 * 17 + dc * 7 + fz * 3 + c1 * 5 + r1 * 11) & 255
  const hit = _baseLineMemo.get(tm, slot, null, bx, by, dc, fz)
  if (hit !== undefined) return hit
  const res = computeBaseLineTerrain(world, bx, by, dx, dy, c0, r0, c1, r1, frozen)
  _baseLineMemo.set(tm, slot, res, null, bx, by, dc, fz)
  return res
}

/** 返回首个命中基地/（冰期）环墙砖的行（纵射线）或列（横射线）；墙/边界先到 = -1。 */
function computeBaseLineTerrain(
  world: World,
  _bx: number,
  _by: number,
  dx: number,
  dy: number,
  c0: number,
  r0: number,
  c1: number,
  r1: number,
  frozen: boolean,
): number {
  const grid = world.tileMap.grid
  if (dy !== 0) {
    let row = r0 + dy
    for (let guard = 0; guard < GRID; guard++, row += dy) {
      if (row < 0 || row >= GRID) return -1
      let wall = false
      for (let c = c0; c <= c1; c++) {
        if (c < 0 || c >= GRID) continue
        const t = grid[row]![c]!
        // 冰冻期把活环墙砖与基地格同等保护：子弹先撞地形后撞坦克，朝自己环墙开火=替敌人拆门
        // （g160 冰期站桩朝下打掉 ring(13,23)）。只在冰期启用，避免平时改写既有射线时序。
        if (t === 'base' || (frozen && t === 'brick' && isBaseRingCell(c, row))) return row
        if (t === 'brick' || t === 'steel' || t === 'water') wall = true
      }
      if (wall) return -1 // 墙先挡住
    }
    return -1
  }
  let col = c0 + dx
  for (let guard = 0; guard < GRID; guard++, col += dx) {
    if (col < 0 || col >= GRID) return -1
    let wall = false
    for (let r = r0; r <= r1; r++) {
      if (r < 0 || r >= GRID) continue
      const t = grid[r]![col]!
      if (t === 'base' || (frozen && t === 'brick' && isBaseRingCell(col, r))) return col
      if (t === 'brick' || t === 'steel' || t === 'water') wall = true
    }
    if (wall) return -1
  }
  return -1
}

export function baseInLine(
  world: World,
  player: Tank,
  dir: 'up' | 'down' | 'left' | 'right',
): boolean {
  const di = dirIdx(dir)
  const dx = DIR_DX[di]!
  const dy = DIR_DY[di]!
  if (dx === 0 && dy === 0) return false
  const bx = shotSpawnXAtDir(player.x, player.w, dx)
  const by = shotSpawnYAtDir(player.y, player.h, dy)
  // 可达性预判（必要条件剪枝，结果不变）：弹丸沿单轴飞行，只有**垂直轴坐标恒定**。
  // 原实现：纵射线（dy≠0）在最内层扫列 c0..c1；横射线（dx≠0）在最内层扫行 r0..r1。
  // 因此一个基地格 (c,r) 要被扫到，必须落在那组垂直轴区间内、且处在射线**前方**
  // （原循环从起始格 +/-1 起走，绝不回看）。以下只做否证 —— 命中候选仍走原逐格扫描。
  const c0 = Math.floor(bx / CELL)
  const r0 = Math.floor(by / CELL)
  const c1 = Math.floor((bx + BULLET - 1) / CELL)
  const r1 = Math.floor((by + BULLET - 1) / CELL)
  const baseCells = world.tileMap.baseCellList()
  if (baseCells.length > 0) {
    let maybe = false
    for (let i = 0; i < baseCells.length; i++) {
      const c = baseCells[i]!
      if (dy !== 0) {
        if (c.c < c0 || c.c > c1) continue
        if (dy < 0 ? c.r >= r0 : c.r <= r0) continue
      } else {
        if (c.r < r0 || c.r > r1) continue
        if (dx < 0 ? c.c >= c0 : c.c <= c0) continue
      }
      maybe = true
      break
    }
    if (!maybe) return false
  }
  const frozen = world.freezeTimer > 0
  const hitAt = baseLineTerrain(world, bx, by, dx, dy, c0, r0, c1, r1, frozen)
  if (hitAt < 0) return false
  const tanks = world.allTanks
  if (dy !== 0) {
    for (let row = r0 + dy; row !== hitAt; row += dy) {
      const y0 = row * CELL
      for (let i = 0; i < tanks.length; i++) {
        const tank = tanks[i]!
        if (!tank.alive || tank.id === player.id) continue
        // 车身与弹丸矩形重叠 ⇒ 子弹打车身，基地安全。
        if (
          tank.x < bx + BULLET &&
          bx < tank.x + tank.w &&
          tank.y < y0 + CELL &&
          y0 < tank.y + tank.h
        )
          return false
      }
    }
    return true
  }
  for (let col = c0 + dx; col !== hitAt; col += dx) {
    const x0 = col * CELL
    for (let i = 0; i < tanks.length; i++) {
      const tank = tanks[i]!
      if (!tank.alive || tank.id === player.id) continue
      if (
        tank.x < x0 + CELL &&
        x0 < tank.x + tank.w &&
        tank.y < by + BULLET &&
        by < tank.y + tank.h
      )
        return false
    }
  }
  return true
}

/**
 * 朝 dir 的弹道是否会先打中自家基地或环墙砖（在任何敌车之前）。
 * 与 `baseInLine` 的区别：① 环墙砖平时也保护（不只冰期）；② 按 6px 弹丸带逐拍扫描，
 * 撞到敌车（或普通砖/钢）就先停 ⇒ 不算自伤（先打敌车 / 墙吸收）。
 * 用途：开火硬门（g36 0:01 下移一行自毁环墙、收尾凿墙穿基地环）。
 */
export function ownBaseBlocked(
  world: World,
  player: Tank,
  dir: 'up' | 'down' | 'left' | 'right',
): boolean {
  const di = dirIdx(dir)
  const dx = DIR_DX[di]!
  const dy = DIR_DY[di]!
  if (dx === 0 && dy === 0) return false
  const bx0 = shotSpawnAtX(player.x, player.w, dir)
  const by0 = shotSpawnAtY(player.y, player.h, dir)
  const grid = world.tileMap.grid
  const tanks = world.allTanks
  let x = bx0
  let y = by0
  for (let step = 0; step < 200; step++) {
    x += dx * 4
    y += dy * 4
    if (x < 0 || x >= GRID * CELL || y < 0 || y >= GRID * CELL) return false
    const c0 = Math.floor(x / CELL)
    const c1 = Math.floor((x + BULLET - 0.001) / CELL)
    const r0 = Math.floor(y / CELL)
    const r1 = Math.floor((y + BULLET - 0.001) / CELL)
    let wall = false
    for (let rr = r0; rr <= r1; rr++) {
      for (let cc = c0; cc <= c1; cc++) {
        if (rr < 0 || rr >= GRID || cc < 0 || cc >= GRID) return false
        const t = grid[rr]![cc]!
        if (t === 'base') return true
        if (t === 'brick' && isBaseRingCell(cc, rr)) return true
        // 水不挡弹（引擎 TileMap.blocksBullet）。
        if (t === 'brick' || t === 'steel') wall = true
      }
    }
    if (wall) return false
    for (let i = 0; i < tanks.length; i++) {
      const t = tanks[i]!
      if (!t.alive || t.id === player.id || t.allegiance !== 'enemy') continue
      if ((t.spawnTimer ?? 0) > 0) continue
      if (x < t.x + t.w && x + BULLET > t.x && y < t.y + t.h && y + BULLET > t.y) {
        // 移动中的敌车只在「沿弹道方向移动」时才算挡弹物：垂直/横向穿过弹带的敌车
        // 会离开弹道（s28-t69 1:00 敌车向右横移、0.8px 擦过向下的 6px 弹带），
        // 不能当作朝自家环墙/基地开火的豁免。沿弹道同轴追射/对撞仍可挡弹（守家）。
        if (world.freezeTimer <= 0 && (t.moving || Math.hypot(t.vx, t.vy) > 0.05)) {
          const parallel =
            dx !== 0 ? Math.abs(t.vx) >= Math.abs(t.vy) : Math.abs(t.vy) >= Math.abs(t.vx)
          if (!parallel) continue
        }
        return false
      }
    }
  }
  return false
}

/**
 * 一辆位于 (x,y)、朝向 dir 的坦克（任意一方）沿自身朝向的 6px 弹丸带，是否会打到 `cell`
 * （在撞到砖/钢/基地之前）。与 `threat.enemyLaneCovers` 的区别：按引擎 6px 弹丸矩形扫格，
 * 不再用 ±2px 的窄带（旧版会把跨在 row 22/23 边界、实际被 row 23 环墙挡住的弹道判成覆盖）。
 * 用途：拾取路线的时间预测安全门、DEFEND 原地守位的“敌火被地形挡住”判据。
 */
const TLC_CACHE_SIZE = 512
const _tlcMemo = new SlotMemo8<boolean>(TLC_CACHE_SIZE)

function dirCode(dir: 'up' | 'down' | 'left' | 'right'): number {
  return dir === 'up' ? 0 : dir === 'down' ? 1 : dir === 'left' ? 2 : 3
}

export function tankLaneCoversCellAt(
  world: World,
  x: number,
  y: number,
  w: number,
  h: number,
  dir: 'up' | 'down' | 'left' | 'right',
  col: number,
  row: number,
  maxCells = 24,
): boolean {
  const tm = world.tileMap
  const i =
    (((x * 4) | 0) * 31 + ((y * 4) | 0) * 17 + col * 7 + row * 3 + maxCells) & (TLC_CACHE_SIZE - 1)
  const dc = dirCode(dir)
  const hit = _tlcMemo.get(tm, i, null, x, y, w, h, dc, col, row, maxCells)
  if (hit !== undefined) return hit
  const res = computeTankLaneCoversCell(world, x, y, w, h, dir, col, row, maxCells)
  _tlcMemo.set(tm, i, res, null, x, y, w, h, dc, col, row, maxCells)
  return res
}

export function tankLaneCoversCell(
  world: World,
  x: number,
  y: number,
  w: number,
  h: number,
  dir: 'up' | 'down' | 'left' | 'right',
  cell: Cell,
  maxCells = 24,
): boolean {
  return tankLaneCoversCellAt(world, x, y, w, h, dir, cell.col, cell.row, maxCells)
}

function computeTankLaneCoversCell(
  world: World,
  x: number,
  y: number,
  w: number,
  h: number,
  dir: 'up' | 'down' | 'left' | 'right',
  cellCol: number,
  cellRow: number,
  maxCells: number,
): boolean {
  const di = dirIdx(dir)
  const dx = DIR_DX[di]!
  const dy = DIR_DY[di]!
  if (dx === 0 && dy === 0) return false
  let bx = shotSpawnXAtDir(x, w, dx)
  let by = shotSpawnYAtDir(y, h, dy)
  // 廉价几何否证（结果是原逐拍扫描的**必要条件**，命中即等价，绝不误判为 false 命中）：
  //  ① 副轴：弹丸带的垂直跨度在整条射线上不变，目标格不在这个跨度里 ⇒ 永远不可能覆盖；
  //  ② 主轴：目标格整块落在弹丸出生点**背后** ⇒ 射线单调前进，永远不会扫到它。
  // 绝大多数调用（`futureLaneCoverage` 的 4 格足迹 × 每个预测位）都在这两步被拒，
  // 省掉每帧最多 96 拍 × 4 格的地形扫描。
  const horizontal = dx !== 0
  const perp = horizontal ? by : bx
  const perp0 = Math.floor(perp / CELL)
  const perp1 = Math.floor((perp + BULLET - 0.001) / CELL)
  const targetPerp = horizontal ? cellRow : cellCol
  if (targetPerp < perp0 || targetPerp > perp1) return false
  const main = horizontal ? bx : by
  const targetMain = horizontal ? cellCol : cellRow
  if (horizontal ? dx > 0 : dy > 0) {
    if (targetMain * CELL + CELL <= main) return false
  } else if (targetMain * CELL >= main + BULLET) {
    return false
  }
  const grid = world.tileMap.grid
  const steps = Math.ceil((maxCells * CELL) / 4)
  for (let i = 0; i <= steps; i++) {
    if (i > 0) {
      bx += dx * 4
      by += dy * 4
    }
    if (bx + BULLET <= 0 || by + BULLET <= 0 || bx >= GRID * CELL || by >= GRID * CELL) return false
    const c0 = Math.max(0, Math.floor(bx / CELL))
    const c1 = Math.min(GRID - 1, Math.floor((bx + BULLET - 0.001) / CELL))
    const r0 = Math.max(0, Math.floor(by / CELL))
    const r1 = Math.min(GRID - 1, Math.floor((by + BULLET - 0.001) / CELL))
    let hitCell = false
    for (let rr = r0; rr <= r1; rr++) {
      for (let cc = c0; cc <= c1; cc++) {
        if (cc === cellCol && rr === cellRow) hitCell = true
        const t = grid[rr]![cc]!
        // 水不挡弹（引擎 TileMap.blocksBullet）。
        if (t === 'brick' || t === 'steel' || t === 'base') return false
      }
    }
    if (hitCell) return true
  }
  return false
}

/**
 * 朝 dir 的弹道是否击中自家基地或环墙砖（地形口径，**忽略坦克遮挡**）。
 *
 * 给 FRENZY 的「绝不朝自家基地/环墙开火」门用：狂暴宣泄连发多颗子弹，先打掉挡路的敌车后
 * 后续子弹仍会命中原弹道上的基地/环墙，所以不能像 `baseInLine` 那样被拦路坦克豁免；
 * 也不受 `freezeTimer` 限制（平时同样保护环墙）。
 */
export function baseOrRingInLine(
  world: World,
  player: Tank,
  dir: 'up' | 'down' | 'left' | 'right',
): boolean {
  const di = dirIdx(dir)
  const dx = DIR_DX[di]!
  const dy = DIR_DY[di]!
  if (dx === 0 && dy === 0) return false
  const bx = shotSpawnXAtDir(player.x, player.w, dx)
  const by = shotSpawnYAtDir(player.y, player.h, dy)
  const grid = world.tileMap.grid
  if (dy !== 0) {
    const c0 = Math.floor(bx / CELL)
    const c1 = Math.floor((bx + BULLET - 1) / CELL)
    let row = Math.floor(by / CELL) + dy
    for (let guard = 0; guard < GRID; guard++, row += dy) {
      if (row < 0 || row >= GRID) return false
      let wall = false
      for (let c = c0; c <= c1; c++) {
        if (c < 0 || c >= GRID) continue
        const t = grid[row]![c]!
        if (t === 'base' || (t === 'brick' && isBaseRingCell(c, row))) return true
        if (t === 'brick' || t === 'steel' || t === 'water') wall = true
      }
      if (wall) return false
    }
    return false
  }
  const r0 = Math.floor(by / CELL)
  const r1 = Math.floor((by + BULLET - 1) / CELL)
  let col = Math.floor(bx / CELL) + dx
  for (let guard = 0; guard < GRID; guard++, col += dx) {
    if (col < 0 || col >= GRID) return false
    let wall = false
    for (let r = r0; r <= r1; r++) {
      if (r < 0 || r >= GRID) continue
      const t = grid[r]![col]!
      if (t === 'base' || (t === 'brick' && isBaseRingCell(col, r))) return true
      if (t === 'brick' || t === 'steel' || t === 'water') wall = true
    }
    if (wall) return false
  }
  return false
}

/** 下一步的 2×2 足迹是否与一辆存活敌车重叠（被顶住的直接原因）。 */
/**
 * 下一步（整格）被哪辆敌车占住 —— **包含 `spawnTimer > 0` 的生成动画中敌人**。
 * 引擎的 `tankHitsTank` 明确让生成中的坦克照样阻挡移动（`SimulationCombat` 注释：
 * "spawning tanks DO block movement"），所以执行器必须看得见它，否则会一直顶着空转
 * （2026-12-10 pickup g67-k05：304/304 拍被挡，其中 113 拍是生成中的敌人）。
 */
/**
 * 朝 dir 迈一步后**被哪辆敌车挡住**（无 = null）。
 *
 * 足迹口径必须与引擎 `updateMovement` 同式：先把垂直轴 `snap` 到 16 的倍数，
 * 再按**像素矩形**判叠（与 `stepStatus` 共用 `snapPerp`）。
 * 旧版用 `tankCell × CELL`（floor 对齐的 32×32 盒）当前缀矩形 —— 坦克在半格之间时
 * 盒会整体偏高/偏一格，把**斜后方一辆并不挡路的敌车**判成挡路 ⇒ `sidestepAround`
 * 反复侧移、路径又把它拉回来（g110-3257：1200 拍净位移 0、0 杀）。
 */
export function tankBlockingStep(
  world: World,
  player: Tank,
  dir: 'up' | 'down' | 'left' | 'right',
  /** 探针步长（px）：缺省 CELL（整格规划口径，保持旧调用不变）；单拍下潜防早停传本拍真实位移。 */
  px: number = CELL,
): Tank | null {
  const s = snapPerp(player, dir)
  const di = dirIdx(dir)
  const nx = s.x + DIR_DX[di]! * px
  const ny = s.y + DIR_DY[di]! * px
  const w = player.w
  const h = player.h
  const tanks = world.tanks
  for (let i = 0; i < tanks.length; i++) {
    const t = tanks[i]!
    if (!t.alive) continue
    if (!(nx + w <= t.x || t.x + t.w <= nx || ny + h <= t.y || t.y + t.h <= ny)) return t
  }
  return null
}

/**
 * 朝 dir 迈一步后**被哪辆己方守卫（`allegiance='ally'`，天降神兵）挡住**（无 = null）。
 *
 * 为什么单独一条（g62 0:29 用户反馈）：
 *   · 引擎 `tankHitsTank` 对**所有**存活坦克（含 ally）判碰撞，但 Rule AI 旧口径
 *     `tankBlockingStep` 只看 `enemy` ⇒ 执行器把己方守卫当空气，一路顶到它身上；
 *   · 引擎 `updateMovement` 在转向时先把垂直轴 `snap` 到 16 的倍数再判碰撞，且**拒绝移动时
 *     不回滚 snap** ⇒ 贴着守卫时它一次转向就能 snap 进玩家车身（AABB 相交 6–8px），之后
 *     双方任何移动都因「仍相交」被拒 ⇒ 永久互相卡死（录像里 player 周围没有敌车却一直发呆）。
 *   · 所以己方守卫要按「不可打、不可顶」的障碍提前一格避让（含生成中的守卫；诱饵不挡路）。
 */
export function allyBlockingStep(
  world: World,
  player: Tank,
  dir: 'up' | 'down' | 'left' | 'right',
): Tank | null {
  const s = snapPerp(player, dir)
  const di = dirIdx(dir)
  const nx = s.x + DIR_DX[di]! * CELL
  const ny = s.y + DIR_DY[di]! * CELL
  const w = player.w
  const h = player.h
  for (const t of world.allTanks) {
    // `t === player` 必须排除：守卫自己就是 ally，否则「朝任何方向迈一步」都会
    // 判定被自己挡住（2×2 车身 vs 16px 步长必然重叠）⇒ 守卫永远不动。
    if (!t.alive || t.allegiance !== 'ally' || t.isDecoy || t === player) continue
    if (!(nx + w <= t.x || t.x + t.w <= nx || ny + h <= t.y || t.y + t.h <= ny)) return t
  }
  return null
}

export function tankBlocksStep(
  world: World,
  player: Tank,
  dir: 'up' | 'down' | 'left' | 'right',
): boolean {
  const t = tankBlockingStep(world, player, dir)
  return t !== null && t.spawnTimer <= 0
}

/**
 * 给定矩形 (x,y,w,h) 与场上存活坦克的 AABB 相交检查。排除自身、尸体与诱饵；
 * 口径与引擎 `SimulationCombat.tankHitsTank` 一致（生成中坦克也阻挡）。
 */
function tankOverlapAt(
  world: World,
  self: Tank | null,
  x: number,
  y: number,
  w: number,
  h: number,
): Tank | null {
  for (const t of world.allTanks) {
    if (!t.alive || t === self || t.isDecoy) continue
    if (x + w <= t.x || t.x + t.w <= x || y + h <= t.y || t.y + t.h <= y) continue
    return t
  }
  return null
}

/**
 * 当前玩家是否已经与一辆存活坦克 AABB 相交（边角互卡）。引擎 `tankHitsTank`
 * 对任何仍相交的新位置都拒绝移动 ⇒ 一旦相交会永久锁死。
 */
export function overlappingTank(world: World, player: Tank): Tank | null {
  return tankOverlapAt(world, player, player.x, player.y, player.w, player.h)
}

/**
 * 本拍若朝 dir 移动，引擎 `updateMovement` 先把垂直轴坐标 snap 到 16 的倍数，
 * 再判碰撞。返回 snap 后（尚未前进）就与坦克相交的那辆坦克 —— 非 null 表示
 * 这一转向会把坦克 snap 进对方边角并造成永久互锁。
 */
export function snappedOverlapTank(
  world: World,
  player: Tank,
  dir: 'up' | 'down' | 'left' | 'right',
): Tank | null {
  const sx = dir === 'up' || dir === 'down' ? snapCell(player.x) : player.x
  const sy = dir === 'up' || dir === 'down' ? player.y : snapCell(player.y)
  return tankOverlapAt(world, player, sx, sy, player.w, player.h)
}

/** 朝 dir 走一步（含引擎垂直轴 snap）后是否会与坦克相交。 */
export function snappedStepOverlapTank(
  world: World,
  player: Tank,
  dir: 'up' | 'down' | 'left' | 'right',
  step: number,
): Tank | null {
  const sx = dir === 'up' || dir === 'down' ? snapCell(player.x) : player.x
  const sy = dir === 'up' || dir === 'down' ? player.y : snapCell(player.y)
  const di = dirIdx(dir)
  return tankOverlapAt(
    world,
    player,
    sx + DIR_DX[di]! * step,
    sy + DIR_DY[di]! * step,
    player.w,
    player.h,
  )
}

/**
 * 敌人按 obs 敌槽 1..4 的**同一口径**排序：与 `obs-encoder` 一致 —— 存活、`allegiance==='enemy'`、
 * `spawnTimer<=0`，按到玩家的**像素中心距离平方**升序，平局 id。
 * 之前按「曼哈顿格距离」排序，与编码器顺序会在斜向场景下错位 ⇒ 实体指针选错目标。
 */
export function enemiesByDistance(world: World, player: Tank): Tank[] {
  const out: Tank[] = []
  const tanks = world.allTanks
  for (let i = 0; i < tanks.length; i++) {
    const t = tanks[i]!
    if (t.alive && t.allegiance === 'enemy' && t.spawnTimer <= 0) out.push(t)
  }
  const px = player.x + player.w / 2
  const py = player.y + player.h / 2
  out.sort((x, y) => {
    const ax = x.x + x.w / 2 - px
    const ay = x.y + x.h / 2 - py
    const bx = y.x + y.w / 2 - px
    const by = y.y + y.h / 2 - py
    return ax * ax + ay * ay - (bx * bx + by * by) || x.id - y.id
  })
  return out
}
