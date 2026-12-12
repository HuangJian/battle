/**
 * defend-threat.ts — 与 `export-goal-labels-v2.ts` 的 DEFEND 标签**同一口径**的基地威胁判定。
 *
 * 背景（2026-12-12 用户裁定）：`defend-gap.ts::isBaseThreat` 的旧锚点 C 要求 `aimedAtBase`
 * （炮口射线先撞 base/环墙砖），比标签脚本窄，会漏掉「不在基地列/行但正在逼近」的车。
 * 用户要求「使用 DEFEND 打标签的逻辑」——这里把 v2 labeler 的判定抽成共享纯函数：
 *
 *   ① `firingMap`：从 4 个基地格 + 当前仍是砖/钢的 8 个环墙格出发，沿 4 方向扫描到首个遮挡，
 *      沿途空格都是「可直射基地/环墙的站位」；敌车**站在**其中（或相邻一格）即 DEFEND；
 *   ② 兜底 `not_aligned && dist(敌车, base) <= 6`：炮口没对准基地但已经贴近基地的车也算。
 *
 * 与 labeler 的差异：本模块只判「这一拍 Greedy 是否该把敌车当基地威胁」，不生成 label 落格
 * 与 `defendCandidates`（那是语料格式，保持 labeler 独占）。
 */
import { BASE_POS, GRID, type Direction } from '../../constants'
import { RING_CELLS } from '../../utils/base-ring'
import type { TileMap } from '../../game/TileMap'
import type { Tank } from '../../types'

export interface CellXY {
  col: number
  row: number
}

export const DEFEND_THREAT_RADIUS = 12
/** `not_aligned` 兜底的近距离阈值（与 v2 标签一致）。 */
export const DEFEND_NOT_ALIGNED_RADIUS = 6
/** 兜底扫描时的最大射线长度（与 labeler 一致）。 */
const RAY_MAX = 40

const BASE_CELLS: ReadonlyArray<CellXY> = [
  { col: BASE_POS.col, row: BASE_POS.row },
  { col: BASE_POS.col + 1, row: BASE_POS.row },
  { col: BASE_POS.col, row: BASE_POS.row + 1 },
  { col: BASE_POS.col + 1, row: BASE_POS.row + 1 },
]

const DIRS: ReadonlyArray<{ dc: number; dr: number }> = [
  { dc: 0, dr: -1 },
  { dc: 0, dr: 1 },
  { dc: -1, dr: 0 },
  { dc: 1, dr: 0 },
]

export function cellOfTank(t: Tank): CellXY {
  return { col: Math.floor(t.x / GRID_CELL), row: Math.floor(t.y / GRID_CELL) }
}

// `GRID` 是格数；`CELL` 才是像素宽。避免把两者混用。
import { CELL as GRID_CELL } from '../../constants'

function manhattan(a: CellXY, b: CellXY): number {
  return Math.abs(a.col - b.col) + Math.abs(a.row - b.row)
}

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
  const targets: CellXY[] = [...BASE_CELLS, ...liveRingTargets(tm)]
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

/** 敌车是否「站/贴」在可直射基地的格位上（v2 标签 `defendHits` 的 score 0/1）。 */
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
 * v2 标签的 `threatCase`：敌车是否与任一基地格/活环墙格同行或同列。
 * 不同行同列 ⇒ `'not_aligned'`（触发 ≤6 格兜底）。
 */
export function threatCase(enemy: CellXY, tm: TileMap): 'aligned' | 'not_aligned' {
  const targets: CellXY[] = [...BASE_CELLS, ...liveRingTargets(tm)]
  for (let i = 0; i < targets.length; i++) {
    const t = targets[i]!
    if (enemy.row !== t.row && enemy.col !== t.col) continue
    return 'aligned'
  }
  return 'not_aligned'
}

/**
 * 单辆敌车是否满足 DEFEND 标签的基地威胁判据。
 * `radius` 缺省 12（= v2 `THREAT_RADIUS`），`firing` 可由 `computeFiringPositions` 预计算复用。
 */
export function isDefendThreat(
  world: { tileMap: TileMap },
  t: Tank,
  firing: Map<number, CellXY> = computeFiringPositions(world.tileMap),
  radius = DEFEND_THREAT_RADIUS,
): boolean {
  if (!t.alive || t.allegiance !== 'enemy' || (t.spawnTimer ?? 0) > 0) return false
  const c = cellOfTank(t)
  const d = manhattan(c, BASE_POS)
  if (d > radius) return false
  if (onFiringPosition(c, firing)) return true
  // 兜底：炮口没对准基地，但已贴到基地 6 格内（v2 标签「不在任何直射线、但距基地 ≤6 格」）。
  return d <= DEFEND_NOT_ALIGNED_RADIUS && threatCase(c, world.tileMap) === 'not_aligned'
}

/** 当前所有满足 DEFEND 标签判据的敌车（每拍最多扫一次 firingMap）。 */
export function defendThreats(
  world: { tileMap: TileMap; allTanks: readonly Tank[] },
  radius = DEFEND_THREAT_RADIUS,
): Tank[] {
  const firing = computeFiringPositions(world.tileMap)
  const out: Tank[] = []
  for (let i = 0; i < world.allTanks.length; i++) {
    const t = world.allTanks[i]!
    if (isDefendThreat(world, t, firing, radius)) out.push(t)
  }
  return out
}

/** `Direction` 仅为与 labeler 的 dirs 数组同型保留（当前四向扫描用 DIRS 字面量）。 */
export type DefendDir = Direction
void RAY_MAX
