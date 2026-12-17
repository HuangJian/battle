/**
 * pathing.ts — 目标解析与路径规划：A1 实体匹配（matchKey + 时间漂移）、目标 → 格、A* 选站。
 */
import { GRID, type Direction } from '../../constants'
import type { World } from '../../game/World'
import type { Tank } from '../../types'
import { findPath, type Cell } from '../../utils/pathfind'
import { tierBits } from './goal-set'
import {
  A1_DRIFT_AGE_MAX,
  A1_DRIFT_MAX,
  A1_DRIFT_TICKS_PER_CELL,
  COVER_ROUTE_SCORE_K,
  FIRE_ROUTE_SCORE_K,
  N,
  TURN_COST_CELLS,
} from './tuning'
import { centerCell, enemiesByDistance, tankCell } from './grid'
import { RING_CELLS } from '../../utils/base-ring'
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
  /** 允许匹配的出生闪烁期目标 id（缺省 undefined = 不匹配任何闪烁期敌车）。 */
  spawnId?: number,
): Tank | null {
  let best: Tank | null = null
  let bestDist = Infinity
  const tanks = world.allTanks
  for (let i = 0; i < tanks.length; i++) {
    const t = tanks[i]!
    // 出生闪烁期只有目标集明确指向的那辆可被锁定（DEFEND/HUNT 在出生位威胁基地时）；
    // 其余闪烁期敌车仍不可当作普通 HUNT 目标（否则 token 失配会误抓刚出生的车）。
    if (!t.alive || t.allegiance !== 'enemy') continue
    if (t.spawnTimer > 0 && t.id !== spawnId) continue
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
 * HUNT 宽松匹配（A/B，见 `types.GoalControllerOptions.huntRelaxMatch`）：
 * matchKey 身份失配时退化成「离参考格最近的存活敌车」（忽略 tier/bonus）。
 * 理由：HUNT 的完成语义是「清场」，具体是哪一辆不重要；而排队目标常因漂移预算
 * （封顶 12 格）或 tier 变化被反复判 invalid ⇒ 执行器原地打转（hunt-gap 实测
 * invalid 计数以千计、干等拍 500+）。
 */
export function nearestEnemy(
  world: World,
  from: Cell,
  allowedIds?: ReadonlySet<number>,
): Tank | null {
  let best: Tank | null = null
  let bestDist = Infinity
  for (const t of world.allTanks) {
    if (!t.alive || t.allegiance !== 'enemy') continue
    if (allowedIds && !allowedIds.has(t.id)) continue // 只在任务目标集内退化（单目标场景不抓错人）
    const c = centerCell(t)
    const d = Math.abs(c.col - from.col) + Math.abs(c.row - from.row)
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
/** 成本图的最大值（用于启发式缩放；数组长度 676，扫描代价可忽略）。 */
function maxOf(a: Float64Array): number {
  let m = 0
  for (let i = 0; i < a.length; i++) if (a[i]! > m) m = a[i]!
  return m
}

/** 路径沿途的开火收益总和（用于候选排序；与 `buildFireBonus` 同索引约定）。 */
function pathBonus(bonus: Float64Array, from: Cell, path: Direction[]): number {
  let col = from.col
  let row = from.row
  let sum = 0
  for (let i = 0; i < path.length; i++) {
    const d = path[i]!
    if (d === 'left') col -= 1
    else if (d === 'right') col += 1
    else if (d === 'up') row -= 1
    else row += 1
    if (col < 0 || col >= N || row < 0 || row >= N) break
    // 索引必须是 `row*GRID+col`：生产者（`fire-route.ts` / `threat.ts`）按 26×26 铺，
    // 用 25 作步长会读到错位的格（2026-12-11 修；与 `chooseAim` 的尺寸校验同口径）。
    sum += bonus[row * GRID + col] ?? 0
  }
  return sum
}

export function chooseAim(
  world: World,
  from: Cell,
  to: Cell,
  brick: boolean,
  cellGoal: boolean,
  threat?: Float64Array | null,
  bonus?: Float64Array | null,
  cover?: Float64Array | null,
  brickCost?: number,
): Direction[] | null {
  // 威胁成本（threat.ts）：把「会和敌弹/枪口同时到」的格子加价，A* 自己绕。
  // 尺寸按 `GRID*GRID`（26×26）校验，与生产者（`threat.ts` / `fire-route.ts`）和
  // `pathfind` 的 `row*GRID+col` 索引同口径。旧版用 25×25 ⇒ 两个数组全部被丢弃，
  // `threatAvoid` / `fireRoute` 一直是空转（2026-12-11 修复，回归测试见
  // `tests/nn/goal-pathing-threat.test.ts`）。
  const threatCosts = threat && threat.length === GRID * GRID ? threat : undefined
  // 开火收益（fire-route.ts）：让路线偏向「沿途能顺路打」的位置。
  const bonusCosts = bonus && bonus.length === GRID * GRID ? bonus : undefined
  // 掩体收益（threat.ts 的 `buildCoverBonus`）：路线偏向敌人看不见的格（R13 路线层）。
  const coverCosts = cover && cover.length === GRID * GRID ? cover : undefined
  // 折扣图的步代价 < 1，Manhattan 启发式会高估剩余代价（A* 不再最优，会错过多走两格但
  // 全程掩体的路线）⇒ 按最大折扣缩 h。只有掩体图在场时才缩：fire-route 的 `bonusCosts`
  // 也是折扣图，但实测「可采纳 h」反而更差（550/4×：受击 2,306→2,506、命中 255→253；
  // 干脆关掉 fire-route 是 2,492/239）—— 它的净收益来自**只翻等长路的平局**。
  // 见 DECISIONS §2026-12-11-heuristic-admissibility-audit；要动先跑那三臂。
  const heuristicScale = coverCosts
    ? Math.max(0.25, 1 - maxOf(coverCosts) - (bonusCosts ? maxOf(bonusCosts) : 0))
    : 1
  // 船期可压水面：规划器与足迹判定（`grid.blocksTank`）必须同口径，否则
  // 「规划器有路、运动层拒绝」= 原地空转（2026-12-10 实测只改规划器 0 例改善）。
  const boat = (world.player?.boatTimer ?? 0) > 0
  // 自家环墙砖不可拆：A* 可以拆普通砖，但不能把「穿过基地环墙」当捷径（g36 收尾凿墙
  // 把 (12,23) 打掉）。只列仍活着的环墙砖：已空的环墙缺口照常可通行。
  const ringBricks: Cell[] = []
  for (let i = 0; i < RING_CELLS.length; i++) {
    const c = RING_CELLS[i]!
    if (world.tileMap.get(c.col, c.row) === 'brick') ringBricks.push(c)
  }
  const hardBlockedCells = ringBricks.length > 0 ? ringBricks : undefined
  // 实体目标：先只算「到敌人格」这一条，可达就用它（与旧行为一致）；
  // 不可达才进下面的邻域回退，避免把「弹槽」当成唯一出路。
  if (!brick && !cellGoal) {
    const direct = findPath(world.tileMap, from, to, {
      breakBrick: true,
      ignoreWater: boat,
      threatCosts,
      bonusCosts,
      coverCosts,
      heuristicScale,
      brickCost,
      hardBlockedCells,
    })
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
    const path = findPath(world.tileMap, from, aim, {
      breakBrick: true,
      ignoreWater: boat,
      threatCosts,
      bonusCosts,
      coverCosts,
      heuristicScale,
      brickCost,
      hardBlockedCells,
    })
    if (!path) continue
    let turns = 0
    let prev = dir0
    for (const d of path) {
      if (prev !== null && d !== prev) turns += 1
      prev = d
    }
    // 选路偏好（用户 2026-12-10）：同长度/同转向的候选里，优先「沿途能顺路打」的那条。
    // A* 内部已按 -bonus 计价，这里再把 bonus 加进候选评分，否则 `path.length` 会把
    // A* 的偏好在最后一步抹掉（实测：只改 A* 内部 ⇒ 逐档零变化）。
    const bs = bonusCosts ? pathBonus(bonusCosts, from, path) : 0
    // 掩体收益也要进候选评分：否则 `path.length` 会把 A* 选出的「稍长但藏得住」的路线抹掉。
    const cs = coverCosts ? pathBonus(coverCosts, from, path) : 0
    const score =
      path.length + TURN_COST_CELLS * turns - FIRE_ROUTE_SCORE_K * bs - COVER_ROUTE_SCORE_K * cs
    if (score < bestScore) {
      bestScore = score
      best = path
    }
  }
  return best
}
