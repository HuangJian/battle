/**
 * grid.ts — 格子/像素几何闸门（纯函数，只读 `world.tileMap` 与坦克矩形）。
 *
 * 2×2 足迹的判法一律按**像素矩形**而不是「格中心 ±1」：移动轴上是非对齐的
 * （x=176.9 实占 176.9..208.9，横跨 3 列），按格子判会漏掉第三列 ⇒ 顶墙却算 free。
 */
import { CELL } from '../../constants'
import type { World } from '../../game/World'
import type { Tank } from '../../types'
import type { Cell } from '../../utils/pathfind'
import { DIR_VECTORS } from '../../utils/direction'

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
  const nx = player.x + dc * CELL
  const ny = player.y + dr * CELL
  const c0 = Math.floor(nx / CELL)
  const c1 = Math.floor((nx + player.w - 1) / CELL)
  const r0 = Math.floor(ny / CELL)
  const r1 = Math.floor((ny + player.h - 1) / CELL)
  let brick = false
  for (let r = r0; r <= r1; r++) {
    for (let c = c0; c <= c1; c++) {
      if (r < 0 || r >= 26 || c < 0 || c >= 26) return 'hard'
      const tile = world.tileMap.grid[r]![c]!
      if (tile === 'steel' || tile === 'water' || tile === 'base') return 'hard'
      if (tile === 'brick') brick = true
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
      if (tile === 'steel' || tile === 'water' || tile === 'base') return false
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
  const nx = player.x + dc * px
  const ny = player.y + dr * px
  const c0 = Math.floor(nx / CELL)
  const c1 = Math.floor((nx + player.w - 1) / CELL)
  const r0 = Math.floor(ny / CELL)
  const r1 = Math.floor((ny + player.h - 1) / CELL)
  for (let r = r0; r <= r1; r++) {
    for (let c = c0; c <= c1; c++) {
      if (r < 0 || r >= 26 || c < 0 || c >= 26) return true
      const tile = world.tileMap.grid[r]![c]!
      if (tile === 'steel' || tile === 'water' || tile === 'base') return true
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
        if (isBrick(world, ru, c)) return true
      }
      return false
    }
    for (
      let c = Math.floor(player.x / CELL);
      c <= Math.floor((player.x + player.w - 1) / CELL);
      c++
    ) {
      if (isBrick(world, r, c)) return true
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
      if (isBrick(world, r, cl)) return true
    }
    return false
  }
  for (
    let r = Math.floor(player.y / CELL);
    r <= Math.floor((player.y + player.h - 1) / CELL);
    r++
  ) {
    if (isBrick(world, r, c)) return true
  }
  return false
}

/** 朝 dir 的射线先命中自家基地 ⇒ 不开火（硬约束；v1 的开火面几乎打不响，属纵深防御）。 */
export function baseInLine(
  world: World,
  player: Tank,
  dir: 'up' | 'down' | 'left' | 'right',
): boolean {
  const cell = tankCell(player)
  const dr = dir === 'up' ? -1 : dir === 'down' ? 1 : 0
  const dc = dir === 'left' ? -1 : dir === 'right' ? 1 : 0
  // 子弹从 2×2 足迹的中缝出发
  let r = cell.row + dr
  let c = cell.col + dc
  const tanks = world.allTanks
  for (let guard = 0; guard < 26; guard++) {
    if (r < 0 || r >= 26 || c < 0 || c >= 26) return false
    const t = world.tileMap.grid[r]![c]!
    if (t === 'base') return true
    if (t === 'steel' || t === 'water' || t === 'brick') return false // 墙先挡住
    for (let i = 0; i < tanks.length; i++) {
      const tank = tanks[i]!
      if (!tank.alive || tank.id === player.id) continue
      const tc = tankCell(tank)
      if (tc.row === r && tc.col === c) return false
    }
    r += dr
    c += dc
  }
  return false
}

/** 下一步的 2×2 足迹是否与一辆存活敌车重叠（被顶住的直接原因）。 */
export function tankBlocksStep(
  world: World,
  player: Tank,
  dir: 'up' | 'down' | 'left' | 'right',
): boolean {
  const cell = tankCell(player)
  const v = DIR_VECTORS[dir]
  const nx = (cell.col + v.dx) * CELL
  const ny = (cell.row + v.dy) * CELL
  const w = player.w
  const h = player.h
  for (const t of world.allTanks) {
    if (!t.alive || t.allegiance !== 'enemy' || t.spawnTimer > 0) continue
    if (!(nx + w <= t.x || t.x + t.w <= nx || ny + h <= t.y || t.y + t.h <= ny)) return true
  }
  return false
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
