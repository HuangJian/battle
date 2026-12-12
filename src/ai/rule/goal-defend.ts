/**
 * goal-defend.ts — 守位（DEFEND 目标格）的三种口径（从 `auto-goal.ts` 拆出，2026-12-12）。
 *
 *   · `defendCellLos`   —— 缺省：守位必须**能从那里打到威胁**（整局 trace：`DEFEND@4,22` 对
 *      `#767@11,25`，守位在基地另一侧，到了也打不到，基地照样挨一发）。
 *   · `defendCoverCell` —— `defendCover` 臂：两辆车从不同方向下来时，站一个能同时照顾两边的位。
 *   · `defendCell`      —— 旧口径兜底：优先封「威胁→基地」的裸奔弹道，否则取威胁同侧、基地上方 2–4 行。
 *
 * 纯函数、只读 `World`、零 RNG。
 */
import { BASE_POS } from '../../constants'
import type { World } from '../../game/World'
import type { Tank } from '../../types'
import { isPassable } from '../../utils/grid-search'
import { cellCanHit, dBaseOf } from './goal-geom'
import { centerCell } from './grid'
import { laneAhead, sealPlate } from './seal'

/**
 * 守位（`defendLos` 臂）：在基地上方 2–5 行、威胁列 ±2 / 基地列 ±1 的可站格里，挑
 * **静态能打到威胁**、离玩家最近（曼哈顿）、列尽量对齐威胁的那一格。找不到 ⇒ null。
 */
export function defendCellLos(
  world: World,
  player: Tank,
  threat: Tank,
): { col: number; row: number } | null {
  const pc = centerCell(player)
  const tc = centerCell(threat)
  const cols: number[] = [BASE_POS.col]
  for (let dc = 1; dc <= 2; dc++) {
    cols.push(tc.col - dc, tc.col + dc)
    cols.push(BASE_POS.col - dc, BASE_POS.col + dc)
  }
  let best: { col: number; row: number } | null = null
  let bestScore = Infinity
  for (let row = BASE_POS.row - 2; row >= BASE_POS.row - 5; row--) {
    if (row < 1) continue
    for (const col of cols) {
      if (col < 1 || col > 23) continue
      if (!isPassable(world.tileMap, col, row, false)) continue
      if (!cellCanHit(world, player, col, row, threat)) continue
      const score = Math.abs(col - pc.col) + Math.abs(row - pc.row) + 2 * Math.abs(col - tc.col)
      if (score < bestScore) {
        bestScore = score
        best = { col, row }
      }
    }
  }
  return best
}

/**
 * 守位覆盖多威胁（`defendCover` 臂）：在基地带（上方 2–6 行）里找一格，**能打到的压家车最多**；
 * 平局取离玩家近、再取离基地近。候选列 = 主威胁列 ±2 / 其它压家车列 ±1 / 基地列 ±1。
 * 一辆也打不到 ⇒ null（退回 `defendCellLos` / `defendCell`）。
 */
export function defendCoverCell(
  world: World,
  player: Tank,
  tanks: readonly Tank[],
  huntRadius: number,
  main: Tank,
): { col: number; row: number } | null {
  const cols: number[] = [BASE_POS.col - 1, BASE_POS.col, BASE_POS.col + 1]
  for (let i = 0; i < tanks.length; i++) {
    const t = tanks[i]!
    if (!t.alive || t.allegiance !== 'enemy' || (t.spawnTimer ?? 0) > 0) continue
    if (dBaseOf(t) > huntRadius) continue
    const c = centerCell(t)
    const span = t === main ? 2 : 1
    for (let dc = -span; dc <= span; dc++) cols.push(c.col + dc)
  }
  const pc = centerCell(player)
  let best: { col: number; row: number } | null = null
  let bestHits = 0
  let bestDist = Infinity
  let bestBase = Infinity
  for (let row = BASE_POS.row - 6; row <= BASE_POS.row - 2; row++) {
    if (row < 1) continue
    for (let ci = 0; ci < cols.length; ci++) {
      const col = cols[ci]!
      if (col < 1 || col > 23) continue
      if (!isPassable(world.tileMap, col, row, false)) continue
      let hits = 0
      for (let i = 0; i < tanks.length; i++) {
        const t = tanks[i]!
        if (!t.alive || t.allegiance !== 'enemy' || (t.spawnTimer ?? 0) > 0) continue
        if (dBaseOf(t) > huntRadius) continue
        if (cellCanHit(world, player, col, row, t)) hits += 1
      }
      if (hits === 0) continue
      const dist = Math.abs(col - pc.col) + Math.abs(row - pc.row)
      const dBaseCell = Math.abs(col - BASE_POS.col) + Math.abs(row - BASE_POS.row)
      if (
        hits > bestHits ||
        (hits === bestHits && (dist < bestDist || (dist === bestDist && dBaseCell < bestBase)))
      ) {
        bestHits = hits
        bestDist = dist
        bestBase = dBaseCell
        best = { col, row }
      }
    }
  }
  return best
}

/** 基地守位：优先封「威胁→基地」的裸奔弹道，否则取威胁同侧、基地上方 2–4 行的可站格。 */
export function defendCell(world: World, threat: Tank): { col: number; row: number } | null {
  const lane = laneAhead(world, threat)
  if (lane === 'base') {
    const plate = sealPlate(world, threat, 6)
    if (plate.length > 0) return plate[0]!
  }
  const c = centerCell(threat)
  const side = c.col < BASE_POS.col ? -1 : c.col > BASE_POS.col + 1 ? 1 : 0
  for (let dr = 2; dr <= 4; dr++) {
    const row = BASE_POS.row - dr
    if (row < 1) continue
    for (let dc = 0; dc <= 4; dc++) {
      const cols = dc === 0 ? [c.col] : [c.col - dc, c.col + dc]
      for (const col of cols) {
        if (col < 1 || col > 23) continue
        if (side !== 0 && (col < BASE_POS.col ? -1 : col > BASE_POS.col + 1 ? 1 : 0) !== side)
          continue
        if (!isPassable(world.tileMap, col, row, false)) continue
        return { col, row }
      }
    }
  }
  return null
}
