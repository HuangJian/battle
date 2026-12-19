/**
 * south-lane.ts — 「南下转直击」提前防守与途中挡弹的纯几何（2026-12-19，g17 录像）。
 *
 * 用户口径：
 *   · 南下转直击的敌车距底行 ≤4 格 ⇒ 不考虑背/侧击，立即赶往敌人底行落位列与基地之间的封路格；
 *   · 玩家尚在赶往底行、所在列处于底行敌人列与基地列之间 ⇒ 能算出对消拍就择机开火，
 *     否则持续开火压制。
 *
 * 只读 World、纯函数、零 RNG、热路径零分配（不构造数组/对象）。
 */
import { BASE_POS, BULLET, CELL, GRID } from '../../../constants'
import { DIR_VECTORS } from '../../../utils/direction'
import { isPassable } from '../../../utils/grid-search'
import type { World } from '../../../game/World'
import type { Tank } from '../../../types'
import { walkDistField } from '../core/distance-field'
import { bulletBaseImpactTicks } from '../core/base-intercept'
import { shotSpawnAtX, shotSpawnAtY } from '../core/shot-model'
import { bottomRowLaneThreat, downLaneFiringThreat } from './defend-threat'

/** 距底行多少格以内触发「南下转直击」提前封路（用户口径 ≤4 格）。 */
export const SOUTH_BOTTOM_WARN_ROWS = 4

function tankGridCol(t: Tank): number {
  return Math.floor(t.x / CELL)
}

function tankGridRow(t: Tank): number {
  return Math.floor(t.y / CELL)
}

function centerCol(t: Tank): number {
  return Math.floor((t.x + t.w / 2) / CELL)
}

function cellOverlapsTank(col: number, row: number, t: Tank): boolean {
  const tc = tankGridCol(t)
  const tr = tankGridRow(t)
  return Math.abs(col - tc) <= 1 && Math.abs(row - tr) <= 1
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
  if (!threat.alive || threat.allegiance !== 'enemy') return null
  const er = tankGridRow(threat)
  if (er >= GRID - 2) return null
  if (BASE_POS.row - er > SOUTH_BOTTOM_WARN_ROWS) return null
  if (!downLaneFiringThreat(world, threat)) return null
  const ec = centerCol(threat)
  const side = ec < BASE_POS.col ? -1 : ec > BASE_POS.col + 1 ? 1 : 0
  if (side === 0) return null
  const eCellCol = tankGridCol(threat)
  const tm = world.tileMap
  const walk = walkDistField(tm, { col: tankGridCol(player), row: tankGridRow(player) }, 24)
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
      const score = wd + 0.5 * dBase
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
 *   `-1` 不适用（不在南下拦截面/未朝下/已在底行）；
 *   `0`  「本拍开火」（无可对消弹道 ⇒ 持续压制；或对消拍就是本拍）；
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
  if (bullets.length === 0) return 0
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
  if (!haveBullet) return 0
  if (bestWait !== Infinity) return bestWait
  // 有在飞来袭弹但当前列/时机无法对消 ⇒ 持续压制。
  return 0
}
