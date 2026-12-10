/**
 * pathing.ts — 目标解析与路径规划：A1 实体匹配（matchKey + 时间漂移）、目标 → 格、A* 选站。
 */
import type { Direction } from '../../constants'
import type { World } from '../../game/World'
import type { Tank } from '../../types'
import { findPath, type Cell } from '../../utils/pathfind'
import { tierBits } from '../goal-set'
import {
  A1_DRIFT_AGE_MAX,
  A1_DRIFT_MAX,
  A1_DRIFT_TICKS_PER_CELL,
  N,
  TURN_COST_CELLS,
} from './tuning'
import { centerCell, enemiesByDistance, tankCell } from './grid'
import type { GoalTokenLike } from './types'

/** 按敌槽（1..4，像素距离排序）取敌人；槽越界/无敌人 ⇒ null。 */
export function pickEntityAtSlot(world: World, slot: number): Tank | null {
  const player = world.player
  if (!player) return null
  const enemies = enemiesByDistance(world, player)
  if (enemies.length === 0) return null
  const idx = Math.min(enemies.length - 1, Math.max(1, slot) - 1)
  return enemies[idx] ?? null
}

/** 目标 → 格（top-left 口径，与 `utils/pathfind` 的 `Cell` 一致）。 */
export function cellOf(world: World, g: GoalTokenLike): Cell | null {
  const kind = g.targetKind ?? 1
  if (kind === 1) {
    const cell = g.cell ?? -1
    if (cell < 0 || cell >= N * N) return null
    return { col: cell % N, row: (cell / N) | 0 }
  }
  const pick = pickEntityAtSlot(world, g.slot ?? 1)
  return pick ? tankCell(pick) : null
}

/**
 * A1 身份匹配：存活敌人里 tier/bonus 与 `key` 相等、中心格离 `from` 曼哈顿 ≤ `maxDrift`，
 * 取最近者（平局取小 id）。零 RNG、每拍一次线性扫描（≤ 敌人上限）。
 *
 * `maxDrift` 由调用方给（`driftBudget()`）：matchKey 的 cell26 是打包拍的位置，目标排队越久
 * 越旧（HUNT 多敌时第 2、第 3 个目标常隔几十拍才轮到）⇒ 固定 ±2 会当场判 invalid。
 */
export function matchEntity(
  world: World,
  key: { tier: number; bonus: boolean; cell26: number },
  from: Cell,
  maxDrift: number,
): Tank | null {
  let best: Tank | null = null
  let bestDist = Infinity
  const tanks = world.allTanks
  for (let i = 0; i < tanks.length; i++) {
    const t = tanks[i]!
    if (!t.alive || t.allegiance !== 'enemy' || t.spawnTimer > 0) continue
    if (tierBits(t.aiState?.level) !== key.tier || !!t.bonus !== key.bonus) continue
    const c = centerCell(t)
    const d = Math.abs(c.col - from.col) + Math.abs(c.row - from.row)
    if (d > maxDrift) continue
    if (d < bestDist || (d === bestDist && best !== null && t.id < best.id)) {
      best = t
      bestDist = d
    }
  }
  return best
}

/**
 * A1 漂移预算（格）：基准 `A1_DRIFT_MAX` + 距上次确认的拍数 / `A1_DRIFT_TICKS_PER_CELL`，
 * 封顶 `A1_DRIFT_AGE_MAX`。敌人最快约 1.5px/拍 ⇒ 1 格 ≈ 11 拍；用 8 拍/格留余量。
 */
export function driftBudget(frame: number, goalsFrame: number, lastMatchFrame: number): number {
  const anchor = lastMatchFrame >= 0 ? lastMatchFrame : goalsFrame
  const age = Math.max(0, frame - anchor)
  return Math.min(A1_DRIFT_AGE_MAX, A1_DRIFT_MAX + Math.floor(age / A1_DRIFT_TICKS_PER_CELL))
}

/**
 * 目标站位选择（2026-12-10）：同一个目标常有 4 个「2×2 足迹覆盖它」的左上角。
 * 只按 A* 长度选，会挑到「路短但要多转一次弯」的站位；hard 的换向≈12 拍，等于 1.5 格，
 * 人类完成片段里 PICKUP 就差这几拍。这里按 `长度 + TURN_COST_CELLS × 换向数` 选。
 *
 * 不改 `findPath` 本身：它是 God AI 共用的，改代价会动 God 行为（新纪元三件套）。
 * 砖目标仍用 `neighborOf` 的 8 个候选（±1/±2 格），只把「第一个可达」换成「分最低的」。
 */
export function chooseAim(
  world: World,
  from: Cell,
  to: Cell,
  brick: boolean,
  cellGoal: boolean,
): Direction[] | null {
  // 船期可压水面：规划器与足迹判定（`grid.blocksTank`）必须同口径，否则
  // 「规划器有路、运动层拒绝」= 原地空转（2026-12-10 实测只改规划器 0 例改善）。
  const boat = (world.player?.boatTimer ?? 0) > 0
  // 实体目标：先只算「到敌人格」这一条，可达就用它（与旧行为一致）；
  // 不可达才进下面的邻域回退，避免把「弹槽」当成唯一出路。
  if (!brick && !cellGoal) {
    const direct = findPath(world.tileMap, from, to, { breakBrick: true, ignoreWater: boat })
    if (direct) return direct
  }
  const cands: Cell[] = brick
    ? [
        { col: to.col, row: to.row - 2 },
        { col: to.col - 2, row: to.row },
        { col: to.col + 2, row: to.row },
        { col: to.col, row: to.row + 2 },
        { col: to.col, row: to.row - 1 },
        { col: to.col - 1, row: to.row },
        { col: to.col + 1, row: to.row },
        { col: to.col, row: to.row + 1 },
      ]
    : !cellGoal
      ? // 实体目标：**敌人所在格优先**（能被 A* 命中就用它，别再挑「更顺路」的邻格——
        // 那会让坦克停在敌人旁边干等，实测 HUNT 完成率从 41% 掉到 26%）。
        // 只有敌人格不可达（贴墙/被围/站在不可站格）才退到邻域，避免「弹槽 = 放生」。
        [
          to,
          { col: to.col - 1, row: to.row },
          { col: to.col + 1, row: to.row },
          { col: to.col, row: to.row - 1 },
          { col: to.col, row: to.row + 1 },
        ]
      : [
          to,
          { col: to.col - 1, row: to.row },
          { col: to.col, row: to.row - 1 },
          { col: to.col - 1, row: to.row - 1 },
        ]
  const dir0 = world.player?.dir ?? null
  let best: Direction[] | null = null
  let bestScore = Infinity
  for (const aim of cands) {
    if (aim.col < 0 || aim.row < 0 || aim.col >= N || aim.row >= N) continue
    const path = findPath(world.tileMap, from, aim, { breakBrick: true, ignoreWater: boat })
    if (!path) continue
    let turns = 0
    let prev = dir0
    for (const d of path) {
      if (prev !== null && d !== prev) turns += 1
      prev = d
    }
    const score = path.length + TURN_COST_CELLS * turns
    if (score < bestScore) {
      bestScore = score
      best = path
    }
  }
  return best
}
