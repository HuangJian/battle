/**
 * fire-route.ts — A* 「沿途可开火」收益图（用户 2026-12-10：向人类表现看齐，选路偏向能交火的路线）。
 *
 * 逐拍对照的结论是：执行器「可打机会」不比人类少（朝向可打拍占比、对齐窗口长度都更高），
 * 缺的是**选路时不为交火服务** —— 最短路过哪条走廊都一样。这里给「站在该格就能沿某个
 * 正方向打到敌人」的格子记**负代价**，A* 会偏向「走得稍长但一路能顺路打」的路线。
 *
 * 判定与 `opportunisticFire` 同口径（前方 ≤ `OPFIRE_MAX_CELLS` 格、横向 ≤ 0.75 格），
 * 但不做射线遮挡检查（那要 100+ 步采样 ×625 格，太贵）；奖励随距离线性衰减。
 * 纯函数、无 RNG，每拍一次 O(敌数 × (2R+1)²)。
 */
import { CELL, GRID } from '../../../constants'
import type { World } from '../../../game/World'
import {
  FIRE_ROUTE_BAND_CELLS,
  FIRE_ROUTE_BONUS,
  FIRE_ROUTE_RANGE_CELLS,
} from '../contracts/tuning'

/** 某个格子作为「射击位」对某个敌人的价值（0 = 打不到）。 */
function cellValue(scx: number, scy: number, ecx: number, ecy: number): number {
  const dx = ecx - scx
  const dy = ecy - scy
  const range = FIRE_ROUTE_RANGE_CELLS * CELL
  const band = FIRE_ROUTE_BAND_CELLS * CELL
  const absDx = Math.abs(dx)
  const absDy = Math.abs(dy)
  // 右侧 / 左侧 / 下方 / 上方四条射线，横向偏差在容差内、纵向在前方 ⇒ 可打
  const fwd = absDx > absDy ? absDx : absDy
  const off = absDx > absDy ? absDy : absDx
  if (fwd <= 0 || fwd > range || off > band) return 0
  return FIRE_ROUTE_BONUS * (1 - fwd / range)
}

/**
 * 每格开火收益（`row*GRID+col`，与 `pathfind` 内部 cellKey 同约定）。
 * 值域 `[0, FIRE_ROUTE_BONUS)`；调用方按拍缓存。
 */
export function buildFireBonus(world: World, out?: Float64Array): Float64Array {
  const buf = out ?? new Float64Array(GRID * GRID)
  if (out) buf.fill(0)
  const tanks = world.allTanks
  const R = FIRE_ROUTE_RANGE_CELLS
  for (let i = 0; i < tanks.length; i++) {
    const e = tanks[i]!
    if (!e.alive || e.allegiance !== 'enemy' || e.spawnTimer > 0) continue
    const ecx = e.x + e.w / 2
    const ecy = e.y + e.h / 2
    const ec = Math.floor(ecx / CELL)
    const er = Math.floor(ecy / CELL)
    for (let dc = -R; dc <= R; dc++) {
      const col = ec + dc
      if (col < 0 || col >= GRID) continue
      for (let dr = -R; dr <= R; dr++) {
        const row = er + dr
        if (row < 0 || row >= GRID) continue
        const v = cellValue((col + 0.5) * CELL, (row + 0.5) * CELL, ecx, ecy)
        if (v <= 0) continue
        const idx = row * GRID + col
        if (v > buf[idx]!) buf[idx] = v
      }
    }
  }
  return buf
}
