/**
 * goals/shoot-stance.ts — SHOOT 站位选择器（plan P4 B3；从 `goal-shoot.ts` 迁出）。
 *
 * 只回答「站哪」（选位/拦截位/狙击位/小挪/覆盖/对枪炮口）；SHOOT 目标价值留在 `goal-shoot.ts`。
 * `goal-shoot.ts` 保留重导出兼容旧 import（tools/tests 无需改动）。
 * 纯函数、只读 World、零 RNG。
 */
import { BASE_POS, CELL, DIR_VECTORS, GRID } from '../../../constants'
import type { World } from '../../../game/World'
import type { Tank } from '../../../types'
import { isPassable } from '../../../utils/grid-search'
import { walkDistField } from '../core/distance-field'
import { vertexForCell } from './freeze-goals'
import { baseInLine, centerCell, isShielded, tankCell } from '../core/grid'
import { FROZEN_SAFE_PX } from '../contracts/tuning'
import { SHOOT_DIRS, dBaseOf, northLaneClear, northLaneKind } from '../core/goal-geom'
import { enemyLaneCoversBox } from '../predict/threat'
import { shootClassAt } from '../predict/lead'
import { predictHitTickAt } from '../core/shot-model'
import {
  buildStanceContext,
  duelOkAtCell,
  inEnemyAdvancePath,
  expectAtCell,
  fireRateNotSlower,
  laneUse,
  shootTickAt,
  spawnTopReachCols,
  stanceCandidateScore,
} from '../predict/stance-eval'

export {
  expectAtCell,
  laneUse,
  predictCoverageAt,
  stanceCellScoreAt,
  shootTickAt,
} from '../predict/stance-eval'
export type { LaneUse } from '../predict/stance-eval'

const SPOT_BAND_MIN = 6
const SPOT_BAND_MAX = 20
const SPOT_NEAR_MIN = 4
const SPOT_NEAR_MAX = 15
const SPOT_DBASE_TARGET = 13
/** 去狙击位的可走步数上限（BFS 步数；要能从远处走回基地带）。 */
const SHOOT_SPOT_WALK_CAP = 14

/**
 * **段尾小挪的候选位：按「收益率」比较，不是按格子数拍脑袋**（用户口径 2026-12-13）。
 *
 * 人类实测（x202 201 局，`tmp/human-stance-move.ts`）：段结束后 100% 会动，首次换格 p50 **6 拍**，
 * 位移 p50 **3 格** / p90 8 / p95 11，**78% 边走边开火**；下一段站位距旧位 p50 4 / p90 12。
 * 所以「≤4 格」是拍脑袋——真正的约束是**时间预算**：走过去 t1 拍不开火，t1 太长就不值。
 *
 * 收益率口径（用户要求的两项比较）：
 *   · 原地站满 `T` 拍：`stayYield = expectAtCell(A, T)`（含「现在就能打」的 1.0 权重）；
 *   · 走过去再打：`moveYield = expectAtCell(B, T − t1)`，`t1 = 走格数 × 每格拍数`
 *     （每格拍数 = `CELL / player.speed`，与执行器 `walkTicks` 同口径）。
 * 只有 `moveYield ≥ stayYield + margin` 且 `t1 ≤ T − minShootTicks`（到地方至少还能打 1.5 秒）才挪；
 * 并列取 t1 更小的。**不设固定半径**：`maxD` 只用来截 BFS，真正的门是时间预算。
 */
export function pickHopCellEV(
  world: World,
  player: Tank,
  tanks: readonly Tank[],
  fromCell: number,
  maxD: number,
  maxBase: number,
  T: number,
  stayYield: number,
  margin: number,
  minShootTicks: number,
): number {
  const fc = fromCell % 25
  const fr = (fromCell / 25) | 0
  if (fc < 0 || fr < 0 || fc >= 25 || fr >= 25) return -1
  const ticksPerCell = CELL / Math.max(0.5, player.speed)
  const dist = walkDistField(world.tileMap, { col: fc, row: fr }, maxD)
  let best = -1
  let bestYield = -1
  let bestT1 = Infinity
  for (let r = 0; r < 25; r++) {
    for (let c = 0; c < 25; c++) {
      const d = dist[r * 25 + c]!
      if (d < 1 || d > maxD) continue
      if (!isPassable(world.tileMap, c, r, false)) continue
      if (Math.abs(c - BASE_POS.col) + Math.abs(r - BASE_POS.row) > maxBase) continue
      const t1 = d * ticksPerCell
      if (t1 > T - minShootTicks) continue
      let covered = false
      for (let i = 0; i < tanks.length; i++) {
        const e = tanks[i]!
        if (!e.alive || e.allegiance !== 'enemy' || (e.spawnTimer ?? 0) > 0) continue
        if (enemyLaneCoversBox(world, e, c * CELL, r * CELL, CELL * 2, CELL * 2)) {
          covered = true
          break
        }
      }
      if (covered) continue
      const moveYield = expectAtCell(world, player, tanks, c, r, T - t1)
      // 必须**严格**更好，且新位真有仗打（0 > 0 不算收益，否则空旷局会在空格之间瞎挪）。
      if (moveYield <= 0 || moveYield <= stayYield + margin) continue
      if (moveYield > bestYield || (moveYield === bestYield && t1 < bestT1)) {
        bestYield = moveYield
        bestT1 = t1
        best = r * 25 + c
      }
    }
  }
  return best
}

export function pickStanceCell(
  world: World,
  player: Tank,
  tanks: readonly Tank[],
  maxWalk: number,
  maxBase: number,
  _horizon: number,
  minScore: number,
  stepW = 1.6,
  northW = 1.0,
  baseW = 0.8,
  forwardW = 1.5,
  nearW = 1.8,
  preferCurrent = false,
  nowW = 0,
  laneW = 0,
  gateW = 0.2,
  futureW = 1,
  muzAllow = 0,
  northLaneW = 0,
  spawnCoverW = 0,
): number {
  const from = tankCell(player)
  const walk = walkDistField(world.tileMap, from, Math.max(1, maxWalk))
  const ctx = buildStanceContext(
    world,
    tanks,
    stepW,
    northW,
    baseW,
    forwardW,
    nearW,
    nowW,
    laneW,
    gateW,
    futureW,
    muzAllow,
    northLaneW,
    spawnCoverW,
  )
  // 已在合格据守格上 ⇒ 原地选它（人类 SHOOT 段 91% 一格不动；邻格分差不足以换位）。
  if (preferCurrent) {
    const dbFrom = Math.abs(from.col - BASE_POS.col) + Math.abs(from.row - BASE_POS.row)
    if (dbFrom <= maxBase && isPassable(world.tileMap, from.col, from.row, false)) {
      const score = stanceCandidateScore(world, player, ctx, from.col, from.row, 0)
      if (score >= minScore) return from.row * 25 + from.col
    }
  }
  let best = -1
  let bestScore = -Infinity
  let bestSteps = Infinity
  for (let r = 0; r < 25; r++) {
    for (let c = 0; c < 25; c++) {
      const steps = walk[r * 25 + c]!
      if (steps < 0 || steps > maxWalk) continue
      const db = Math.abs(c - BASE_POS.col) + Math.abs(r - BASE_POS.row)
      if (db > maxBase) continue
      if (!isPassable(world.tileMap, c, r, false)) continue
      const score = stanceCandidateScore(world, player, ctx, c, r, steps)
      if (!(score >= minScore)) continue
      if (
        score > bestScore ||
        (score === bestScore && (steps < bestSteps || (steps === bestSteps && r * 25 + c < best)))
      ) {
        bestScore = score
        bestSteps = steps
        best = r * 25 + c
      }
    }
  }
  // 上半区北向模式（硬门拒绝钢墙北向格）在步行范围内找不到合格位 ⇒ 回落普通口径，
  // 不把原本能开的 SHOOT 变成 HUNT（g12 等 9 局满池翻转回归的收紧）。
  if (best < 0 && (northLaneW > 0 || spawnCoverW > 0)) {
    const ctx0 = buildStanceContext(
      world,
      tanks,
      stepW,
      northW,
      baseW,
      forwardW,
      nearW,
      nowW,
      laneW,
      gateW,
      futureW,
      muzAllow,
    )
    bestScore = -Infinity
    bestSteps = Infinity
    for (let r = 0; r < 25; r++) {
      for (let c = 0; c < 25; c++) {
        const steps = walk[r * 25 + c]!
        if (steps < 0 || steps > maxWalk) continue
        const db = Math.abs(c - BASE_POS.col) + Math.abs(r - BASE_POS.row)
        if (db > maxBase) continue
        if (!isPassable(world.tileMap, c, r, false)) continue
        const score = stanceCandidateScore(world, player, ctx0, c, r, steps)
        if (!(score >= minScore)) continue
        if (
          score > bestScore ||
          (score === bestScore && (steps < bestSteps || (steps === bestSteps && r * 25 + c < best)))
        ) {
          bestScore = score
          bestSteps = steps
          best = r * 25 + c
        }
      }
    }
  }
  return best
}

/**
 * **拦截位**（用户口径 2026-12-13「按敌人→基地走廊选位」）：不选「预期最高的格」，
 * 选**站在敌车回基地的走廊上、且这条走廊我能打穿**的格。
 *
 * 判据（全部是几何，不是打分玄学）：
 *   · 候选格在玩家 `maxWalk` 步内、2×2 可站、`dBase ∈ [6, maxBase]`、不在任何敌车炮口射线上；
 *   · 对四个方向各看一次「车道是否可用」（`laneUse` 非空：通，或只隔 ≤4 格砖）；
 *   · 车道带（2 格宽、2–16 格远）里数**朝基地走的外侧敌车**（`dBase(敌) > dBase(格)`）；
 *   · 分 = Σ (1 + (16 − 距离)/16) × (1 通 / 0.6 隔砖)；**至少要有一辆**，否则不算拦截位。
 * 返回 `{ cell, hits }`；`hits` = 覆盖到的外侧来车数（供出段判据用）。
 */
interface InterceptSpot {
  cell: number
  hits: number
}

export function pickInterceptSpot(
  world: World,
  player: Tank,
  tanks: readonly Tank[],
  maxWalk: number,
  maxBase: number,
  maxEnemyDist = 16,
  outerOnly = false,
): InterceptSpot | null {
  const from = tankCell(player)
  const walk = walkDistField(world.tileMap, from, Math.max(1, maxWalk))
  let best: InterceptSpot | null = null
  let bestScore = 0
  let bestWalk = Infinity
  for (let r = 0; r < 25; r++) {
    for (let c = 0; c < 25; c++) {
      const steps = walk[r * 25 + c]!
      if (steps < 0 || steps > maxWalk) continue
      const dbCell = Math.abs(c - BASE_POS.col) + Math.abs(r - BASE_POS.row)
      if (dbCell < 6 || dbCell > maxBase) continue
      if (!isPassable(world.tileMap, c, r, false)) continue
      let muzzled = false
      if (!isShielded(player)) {
        for (let i = 0; i < tanks.length; i++) {
          const e = tanks[i]!
          if (!e.alive || e.allegiance !== 'enemy' || (e.spawnTimer ?? 0) > 0) continue
          if (enemyLaneCoversBox(world, e, c * CELL, r * CELL, CELL * 2, CELL * 2)) {
            muzzled = true
            break
          }
        }
      }
      if (muzzled) continue
      let score = 0
      let hits = 0
      for (let d = 0; d < SHOOT_DIRS.length; d++) {
        const dir = SHOOT_DIRS[d]!
        // 用 `shootClassAt`（通 / 只隔砖 / 被钢挡）而不是 `laneUse`（只认 4 格内的单砖）：
        // 人类站的走廊很多是「隔一排砖」的，`laneUse` 会把它们全判成不可用。
        const cls = shootClassAt(world, c * CELL + CELL / 2, r * CELL + CELL / 2, dir, player)
        // 被钢/基地挡死的方向不算火线（g3 0:15：钢墙后打不到人）。
        if (cls === 'blocked') continue
        const v = DIR_VECTORS[dir]
        // 通的车道远优于「隔砖」：人类站的位 56% 拍有车在带里、且枪能直接打过去。
        const weight = cls === 'carve' ? 0.2 : 1
        for (let i = 0; i < tanks.length; i++) {
          const e = tanks[i]!
          if (!e.alive || e.allegiance !== 'enemy' || (e.spawnTimer ?? 0) > 0) continue
          const ec = centerCell(e)
          const along = v.dx !== 0 ? (ec.col - c) * v.dx : (ec.row - r) * v.dy
          const across = v.dx !== 0 ? ec.row - r : ec.col - c
          if (along < 4 || along > maxEnemyDist) continue
          if (across < -1 || across > 1) continue
          // 「外侧」车（比我更远离基地）权重大：拦截位的本质是**站在敌人回基地的走廊上**；
          // 已经绕过我的车只给 0.3（打了也救不了基地）。`outerOnly` 保留成硬过滤做 A/B。
          const outer = dBaseOf(e) > dbCell
          if (outerOnly && !outer) continue
          // 距离 4–12 格最值钱（人类开段时最近敌 p50 ~10），更近/更远都衰减。
          const band = along >= 4 && along <= 12 ? 1 : 0.5
          score += (1 + (maxEnemyDist - along) / maxEnemyDist) * weight * band * (outer ? 1 : 0.3)
          hits += 1
        }
      }
      if (hits === 0) continue
      if (score > bestScore || (score === bestScore && steps < bestWalk)) {
        bestScore = score
        bestWalk = steps
        best = { cell: r * 25 + c, hits }
      }
    }
  }
  return best
}

/** 当前位置「外侧来车覆盖数」（出段判据：走廊空了就走）。 */
export function interceptHitsAt(
  world: World,
  player: Tank,
  tanks: readonly Tank[],
  cell: number,
  maxEnemyDist = 16,
  outerOnly = false,
): number {
  const c = cell % 25
  const r = (cell / 25) | 0
  const dbCell = Math.abs(c - BASE_POS.col) + Math.abs(r - BASE_POS.row)
  let hits = 0
  for (let d = 0; d < SHOOT_DIRS.length; d++) {
    const dir = SHOOT_DIRS[d]!
    shootClassAt(world, c * CELL + CELL / 2, r * CELL + CELL / 2, dir, player)
    const v = DIR_VECTORS[dir]
    for (let i = 0; i < tanks.length; i++) {
      const e = tanks[i]!
      if (!e.alive || e.allegiance !== 'enemy' || (e.spawnTimer ?? 0) > 0) continue
      const ec = centerCell(e)
      const along = v.dx !== 0 ? (ec.col - c) * v.dx : (ec.row - r) * v.dy
      const across = v.dx !== 0 ? ec.row - r : ec.col - c
      if (along < 2 || along > maxEnemyDist) continue
      if (across < -1 || across > 1) continue
      if (outerOnly && dBaseOf(e) <= dbCell) continue
      hits += 1
    }
  }
  return hits
}

/**
 * 人类狙击位的读数（185 局 1705 段，2026-12-12）——站位选择的模仿目标：
 *   · **开局第一个 SHOOT 段**（180 局）：离最近敌 p25 6 / p50 10 / p75 15；与最近敌同行/同列 51.7%；
 *     同行/列敌车数 ≥2 只有 6.7%；dBase p50 13；不在敌车炮口射线 96.1%；起点对齐 39.4%；
 *     离出生点 p50 12（96.7% 站到 ≥5 格外）。
 *   · **HUNT→SHOOT 切换**（846 段、跳过 freeze）：离最近敌 p25 4 / p50 7 / p75 11；同行/同列 69.7%；
 *     ≥2 辆 14.8%；dBase p50 12；不在炮口射线 87.1%；起点对齐 58.2%；离出生点 p50 13。
 */
export function pickSnipeSpot(
  world: World,
  player: Tank,
  tanks: readonly Tank[],
  opening: boolean,
): { cell: number; hits: number } | null {
  const pc = centerCell(player)
  const bv = player.bulletSpeed
  // 最近敌（人类 94% 的 SHOOT 打的就是这辆）：站位优先对齐它。
  let nearCol = -1
  let nearRow = -1
  let nearD = Infinity
  for (let i = 0; i < tanks.length; i++) {
    const t = tanks[i]!
    if (!t.alive || t.allegiance !== 'enemy' || (t.spawnTimer ?? 0) > 0) continue
    const c = centerCell(t)
    const d = Math.abs(c.col - pc.col) + Math.abs(c.row - pc.row)
    if (d < nearD) {
      nearD = d
      nearCol = c.col
      nearRow = c.row
    }
  }
  const walk = walkDistField(world.tileMap, tankCell(player), SHOOT_SPOT_WALK_CAP)
  let bestCell = -1
  let bestHits = 0
  let bestNorth = false
  let bestNearAlign = false
  let bestBand = 0
  let bestBaseGap = Infinity
  let bestWalk = Infinity
  let bestCol = 0
  let bestRow = 0
  // 全图扫「基地带」：位置由基地附近主导，而不是玩家身边。
  for (let row = 1; row <= 23; row++) {
    for (let col = 1; col <= 23; col++) {
      const dBaseCell = Math.abs(col - BASE_POS.col) + Math.abs(row - BASE_POS.row)
      if (dBaseCell < SPOT_BAND_MIN || dBaseCell > SPOT_BAND_MAX) continue
      const steps = walk[row * 25 + col]!
      if (steps < 0) continue
      let hits = 0
      let nearestToCell = Infinity
      for (let i = 0; i < tanks.length; i++) {
        const t = tanks[i]!
        if (!t.alive || t.allegiance !== 'enemy' || (t.spawnTimer ?? 0) > 0) continue
        const c = centerCell(t)
        const dc = Math.abs(c.col - col) + Math.abs(c.row - row)
        if (dc < nearestToCell) nearestToCell = dc
        if (c.col === col || c.row === row) hits += 1
      }
      if (hits === 0) continue
      const north = northLaneClear(world, col, row)
      // 开局：必须有朝北的长射界（敌人从北边下来）。
      if (opening && !north) continue
      const nearAlign = nearCol >= 0 && (nearCol === col || nearRow === row)
      const band =
        nearestToCell >= SPOT_NEAR_MIN &&
        nearestToCell <= SPOT_NEAR_MAX &&
        dBaseCell >= SPOT_BAND_MIN + 2 &&
        dBaseCell <= SPOT_BAND_MAX - 2
          ? 1
          : 0
      const baseGap = Math.abs(dBaseCell - SPOT_DBASE_TARGET)
      const better =
        north !== bestNorth
          ? north
          : nearAlign !== bestNearAlign
            ? nearAlign
            : hits !== bestHits
              ? hits > bestHits
              : band !== bestBand
                ? band > bestBand
                : baseGap !== bestBaseGap
                  ? baseGap < bestBaseGap
                  : steps < bestWalk
      if (!better) continue
      if (vertexForCell(world, col, row) < 0) continue
      if (!duelOkAtCell(world, player, col, row, tanks)) continue
      // R1（用户 2026-12-28）：SHOOT 选位原则上不选敌车当前前进方向走廊格。
      if (inEnemyAdvancePath(col * CELL, row * CELL, CELL * 2, CELL * 2, tanks)) continue
      bestCell = row * 25 + col
      bestHits = hits
      bestNorth = north
      bestNearAlign = nearAlign
      bestBand = band
      bestBaseGap = baseGap
      bestWalk = steps
      bestCol = col
      bestRow = row
    }
  }
  if (bestCell < 0) return null
  // 验证：这个位真的能打到至少一辆车（否则是个看着好、实际上被墙堵死的位）。
  for (let i = 0; i < tanks.length; i++) {
    const t = tanks[i]!
    if (!t.alive || t.allegiance !== 'enemy' || (t.spawnTimer ?? 0) > 0) continue
    const c = centerCell(t)
    if (c.col !== bestCol && c.row !== bestRow) continue
    for (let k = 0; k < SHOOT_DIRS.length; k++) {
      if (
        predictHitTickAt(
          world,
          bestCol * CELL,
          bestRow * CELL,
          player.w,
          player.h,
          bv,
          t,
          SHOOT_DIRS[k]!,
          true,
        ) >= 0
      ) {
        return { cell: bestCell, hits: bestHits }
      }
    }
  }
  return null
}

/**
 * **压着我的炮口里，有几门我当场回不了击**（用户口径 2026-12-13「对枪」）。
 *
 * 旧的 `duelAdvantage` 要求「0 个炮口对着我」才站——但在狙击位上，正对着我的那辆敌车
 * 往往正是我要打的那辆：两发炮弹在中间对撞（引擎里子弹相撞互消），这不是挨打，**是对枪**。
 * 人类的 SHOOT 段里就有 6.9% 的拍被炮口压着（`tmp/human-shoot-struct.ts`，201 局）。
 * 所以这里只数「我这一拍打不到它」的炮口（含 power 车：一炮破墙/连穿，不能对枪）。
 *
 * 与 `duelAdvantage` 的关系：`uncoveredMuzzles() === 0` 时才对枪有优势；`shootDuel` 关时
 * 仍按旧的「任何炮口压着就撤」。
 */
export function uncoveredMuzzles(
  world: World,
  player: Tank,
  tanks: readonly Tank[],
  alignedOnly = false,
): number {
  const tc = tankCell(player)
  const v = DIR_VECTORS[player.dir]
  let n = 0
  for (let i = 0; i < tanks.length; i++) {
    const t = tanks[i]!
    if (!t.alive || t.allegiance !== 'enemy' || (t.spawnTimer ?? 0) > 0) continue
    if (!enemyLaneCoversBox(world, t, player.x, player.y, player.w, player.h)) continue
    // 开火比玩家快的车不能对枪（A/B 2026-12-13 的 power 口径，2026-12-28 改为比 `fireCooldown`
    // 而非 kind：未来 mod 改数值/加类型都自动跟随）。
    if (!fireRateNotSlower(player, t)) {
      n += 1
      continue
    }
    if (shootTickAt(world, player, t) >= 0) {
      if (!alignedOnly) continue
      // 只有「正对着我的朝向」才算对枪：斜向的炮口我的弹不会和它对撞，站定就是白挨。
      const ec = centerCell(t)
      const along = v.dx !== 0 ? (ec.col - tc.col) * v.dx : (ec.row - tc.row) * v.dy
      const across = v.dx !== 0 ? ec.row - tc.row : ec.col - tc.col
      if (along >= 1 && across >= -1 && across <= 1) continue
    }
    n += 1
  }
  return n
}

interface SnipeStancePickOptions {
  maxWalk: number
  maxBase: number
  minBase?: number
  horizon: number
  minExpect: number
  minScore: number
  stepW?: number
  northW?: number
  corridorW?: number
  nearMin?: number
  /** 北向为砖墙时的 `northVal`（默认 0.45）。 */
  brickNorthVal?: number
  preferCell?: number
  preferBonus?: number
  /** 冷却中的旧位格（冷却期内不选它；其它格不受冷却限制）。 */
  excludeCell?: number
  /** 额外排除的格集合（如刚放弃的上一死位，防 A→B→A 往返）。 */
  excludeCells?: readonly number[]
  /** 换位专用：排除玩家当前 2×2 足迹已覆盖的格（「换位」必须是物理移动，不是同格换标签）。 */
  excludeCoveredByPlayer?: boolean
}

/**
 * **走廊预占选位器**（用户口径 2026-12-24 SHOOT 三问题修复）：
 * 为「据守狙击位」选格，而不是选「当前就能打中的敌车所在格」。
 *
 * 与人类 SHOOT 站位实测对齐的特征（x222 哈希已验证窗口内 1453 段）：
 *   · 站位多落在出生点顶部横向走廊覆盖列（首段 97.7%、后段 99.1%）且朝北向弹带非钢挡（clear/brick）；
 *   · **预占来路**：段首只有 33% 当前火线有敌车，但 `expectAtCell(240)` p50=2（≥0.9 占 83–89%）⇒
 *     预期进火线车数为主项，**不把「当前 anyInLine」当硬门**；
 *   · 玩家会主动走数格去更好的位（首段前 120 拍向北走 p50 5 格）⇒ 候选半径按真实 BFS `walk` 步数，
 *     步数成本温和（每步 ~0.35 分，不能每步罚 2.5 分把人锁死在原地）；
 *   · 安全：2×2 可站、不被无法对枪的炮口压（`duelOkAtCell`）、最近敌距 ≥ `nearMin`（默认 3 格）。
 *
 * 性能：先对过滤后的候选格做轻量预评分取前 10 名（外加 `preferCell` 若未进榜），只对这 ≤11 个格算
 * `expectAtCell`（避免对上百个候选逐个跑 `laneWalkDist` BFS）。纯函数、只读 World、零 RNG。
 */
export function pickSnipeStance(
  world: World,
  player: Tank,
  tanks: readonly Tank[],
  o: SnipeStancePickOptions,
): { cell: number; expect: number; score: number } | null {
  const maxWalk = Math.max(0, Math.floor(o.maxWalk))
  const minBase = Math.max(0, o.minBase ?? 5)
  const stepW = o.stepW ?? 0.35
  const northW = o.northW ?? 1.2
  const corridorW = o.corridorW ?? 1.5
  const nearMin = o.nearMin ?? 3
  const brickNorthVal = o.brickNorthVal ?? 0.45
  const preferCell = o.preferCell ?? -1
  const preferBonus = o.preferBonus ?? 0
  const excludeCell = o.excludeCell ?? -1
  const from = tankCell(player)
  const walk = walkDistField(world.tileMap, from, Math.max(1, maxWalk))
  const reach = spawnTopReachCols(world)
  const minC = Math.max(0, from.col - maxWalk)
  const maxC = Math.min(GRID - 2, from.col + maxWalk)
  const minR = Math.max(0, from.row - maxWalk)
  const maxR = Math.min(GRID - 2, from.row + maxWalk)

  interface Cand {
    c: number
    r: number
    steps: number
    pre: number
  }
  const cands: Cand[] = []
  for (let r = minR; r <= maxR; r++) {
    for (let c = minC; c <= maxC; c++) {
      const idx = r * 25 + c
      if (idx === excludeCell) continue
      if (o.excludeCells && o.excludeCells.includes(idx)) continue
      if (
        o.excludeCoveredByPlayer &&
        c >= from.col &&
        c <= from.col + 1 &&
        r >= from.row &&
        r <= from.row + 1
      )
        continue
      const steps = walk[idx]!
      if (steps < 0 || steps > maxWalk) continue
      const db = Math.abs(c - BASE_POS.col) + Math.abs(r - BASE_POS.row)
      if (db < minBase || db > o.maxBase) continue
      if (!isPassable(world.tileMap, c, r, false)) continue
      if (!duelOkAtCell(world, player, c, r, tanks)) continue
      // R1（用户 2026-12-28）：SHOOT 选位原则上不选敌车当前前进方向走廊格。
      if (inEnemyAdvancePath(c * CELL, r * CELL, CELL * 2, CELL * 2, tanks)) continue
      let near = 999
      for (let i = 0; i < tanks.length; i++) {
        const t = tanks[i]!
        if (!t.alive || t.allegiance !== 'enemy' || (t.spawnTimer ?? 0) > 0) continue
        const tc = centerCell(t)
        const d = Math.abs(tc.col - c) + Math.abs(tc.row - r)
        if (d < near) near = d
      }
      if (near < nearMin) continue
      const nk = northLaneKind(world, c, r)
      // 北向钢墙挡死给负分（不硬拒，允许四向其它向极好的位入选），防止滞回偏好把玩家留在龟缩位。
      const northVal = nk === 'clear' ? 1 : nk === 'brick' ? brickNorthVal : -0.8
      const cor =
        (c > 0 && reach[c - 1] === 1) ||
        reach[c] === 1 ||
        (c + 1 < reach.length && reach[c + 1] === 1)
          ? 1
          : 0
      let lanes = 0
      for (let d = 0; d < SHOOT_DIRS.length; d++) {
        if (laneUse(world, c, r, SHOOT_DIRS[d]!, 4, player) !== null) lanes++
      }
      const pre =
        northW * northVal +
        corridorW * cor +
        0.15 * lanes -
        stepW * steps +
        (idx === preferCell ? preferBonus : 0)
      cands.push({ c, r, steps, pre })
    }
  }
  if (cands.length === 0) return null
  cands.sort((a, b) => b.pre - a.pre || a.steps - b.steps || a.r * 25 + a.c - (b.r * 25 + b.c))
  const shortlist = cands.slice(0, 10)
  if (preferCell >= 0 && !shortlist.some((x) => x.r * 25 + x.c === preferCell)) {
    const pc = cands.find((x) => x.r * 25 + x.c === preferCell)
    if (pc) shortlist.push(pc)
  }
  let best: { cell: number; expect: number; score: number; steps: number } | null = null
  for (const cd of shortlist) {
    const exp = expectAtCell(world, player, tanks, cd.c, cd.r, o.horizon)
    if (exp < o.minExpect) continue
    const score = cd.pre + exp
    if (score < o.minScore) continue
    const cellIdx = cd.r * 25 + cd.c
    if (
      !best ||
      score > best.score ||
      (score === best.score &&
        (cd.steps < best.steps || (cd.steps === best.steps && cellIdx < best.cell)))
    ) {
      best = { cell: cellIdx, expect: exp, score, steps: cd.steps }
    }
  }
  return best ? { cell: best.cell, expect: best.expect, score: best.score } : null
}

interface LosStancePickOptions {
  maxWalk: number
  maxBase: number
  minBase?: number
  /** 入选最低真实弹道价值（`nowGeo + leadW * leadGeo`；1.0/0.8 口径下代表至少 1 个可命中解）。 */
  minValue: number
  /** 匀速提前量拦截解允许的最大子弹飞行拍数（默认 90 拍 ≈ 1.5 秒）。 */
  leadTicks?: number
  /** 纯提前量解（当前弹带未直接套住敌框、但匀速拦截有解）的权重（默认 0.8）。 */
  leadW?: number
  stepW?: number
  northW?: number
  corridorW?: number
  nearMin?: number
  preferCell?: number
  preferBonus?: number
  excludeCell?: number
  excludeCells?: readonly number[]
  excludeCoveredByPlayer?: boolean
  /** 禁止候选格比玩家当前 top-left 行更南超过 1 格（不往南拉去蹲点）。 */
  noSouthPull?: boolean
  /** 入选候选格最少提前量火线解数（`cross >= minCross`；默认 0 不限）。 */
  minCross?: number
  /** true = 排序中 northW/corridorW 直接加权（不再乘 0.4/0.3 缩水），brickNorthVal 生效；默认 false 保旧公式。 */
  northDirect?: boolean
  /** 北向隔砖候选的 northVal（仅 `northDirect` 开启时生效，缺省 0.6）。 */
  brickNorthVal?: number
  /** 正北方向可发射价值（`upValue`）独立权重（>0 时启用方向分解打分，替代 los.value 主项）。 */
  upLosW?: number
  /** 非正北方向价值权重（`upLosW` 开启时生效，默认 1）。 */
  sideLosW?: number
  /** 北向钢墙 northVal（默认 -1）。 */
  northSteelVal?: number
  /** 精确弹道评估的预筛短名单长度（默认 24）。 */
  shortlistN?: number
}

/**
 * 候选像素位置 `(x, y)` 的真实可发射价值（2026-12-24，替代 `expectAtCell` 的伪预期）：
 * 从坦克假想左上角 `(x, y)` 朝四向评估 `predictHitTickAt`（不含会打中基地的方向）：
 *   · `nowGeo`：`frozenSafe` 敌车数（静态射线可达且弹到前敌车位移 ≤8px 跑不出弹带）；
 *   · `leadGeo`：非 `frozenSafe`、但匀速提前量拦截解在 `leadTicks` 拍内可命中的敌车数（同一敌车只计一次）。
 * 与 `tryDirectFire` 的可发射模型一致：不计砖墙后敌人，也不计「静态弹带擦过但移动中打不中」的幻影。
 * 纯函数、只读 World、零 RNG。
 */
export function evalStanceLosAt(
  world: World,
  player: Tank,
  tanks: readonly Tank[],
  x: number,
  y: number,
  leadTicks = 90,
  leadW = 0.8,
): { nowGeo: number; leadGeo: number; value: number; cross: number; upValue: number } {
  // baseInLine 只读 x/y/w/h/id（且假定调用方传的是玩家坦克）；免整辆 Tank 展开。
  const fake = { x, y, w: player.w, h: player.h, id: player.id } as Tank
  const bv = player.bulletSpeed
  const nDir = SHOOT_DIRS.length
  const upIdx = SHOOT_DIRS.indexOf('up')
  const baseFlags: boolean[] = []
  for (let d = 0; d < nDir; d++) baseFlags.push(baseInLine(world, fake, SHOOT_DIRS[d]!))
  let nowGeo = 0
  let leadGeo = 0
  let cross = 0
  let upValue = 0
  for (let i = 0; i < tanks.length; i++) {
    const e = tanks[i]!
    if (!e.alive || e.allegiance !== 'enemy' || (e.spawnTimer ?? 0) > 0) continue
    let evx = e.vx
    let evy = e.vy
    let speed = Math.hypot(evx, evy)
    if (speed < 0.05 && e.moving) {
      const dv = DIR_VECTORS[e.dir]
      evx = dv.dx * e.speed
      evy = dv.dy * e.speed
      speed = Math.hypot(evx, evy)
    }
    let safeFrozen = false
    let upFrozen = false
    for (let d = 0; d < nDir; d++) {
      if (baseFlags[d]) continue
      const fr = predictHitTickAt(world, x, y, player.w, player.h, bv, e, SHOOT_DIRS[d]!, true)
      if (fr >= 0 && fr <= leadTicks && speed * fr <= FROZEN_SAFE_PX) {
        if (d === upIdx) upFrozen = true
        if (!safeFrozen) safeFrozen = true
      }
    }
    // cross：与 `anyInLine` 同源的提前量命中解（`predictHitTickAt(frozen=false)` 在 leadTicks 内有解）。
    let leadHit = false
    let upLead = false
    for (let d = 0; d < nDir; d++) {
      if (baseFlags[d]) continue
      const lt = predictHitTickAt(
        world,
        x,
        y,
        player.w,
        player.h,
        bv,
        e,
        SHOOT_DIRS[d]!,
        false,
        0,
        evx,
        evy,
      )
      if (lt >= 0 && lt <= leadTicks) {
        if (d === upIdx) upLead = true
        if (!leadHit) leadHit = true
      }
    }
    if (leadHit) cross++
    if (safeFrozen) nowGeo++
    else if (leadW > 0 && leadHit) leadGeo++
    if (upFrozen) upValue += 1
    else if (leadW > 0 && upLead) upValue += leadW
  }
  return { nowGeo, leadGeo, value: nowGeo + leadW * leadGeo, cross, upValue }
}

/**
 * 真实弹道视线选位器（`shootLosPick`）：在 BFS `maxWalk` 内挑 `value`（真实可命中敌车解数）最高的安全位。
 * 预筛用「共行列对齐敌数 + 北向/出生走廊几何」取前 16 名做精确 `predictHitTickAt` 评估（计算量 ≤ 旧 `expectAtCell` 短名单）；
 * 最终排序以真实弹道 `value` 为主项（1 辆可命中敌车压过走廊/步数的细调权重），辅以少量走廊/步数/滞回偏好。
 */
export function pickLosStance(
  world: World,
  player: Tank,
  tanks: readonly Tank[],
  o: LosStancePickOptions,
): { cell: number; expect: number; score: number } | null {
  const maxWalk = Math.max(0, Math.floor(o.maxWalk))
  const minBase = Math.max(0, o.minBase ?? 5)
  const stepW = o.stepW ?? 0.2
  const northW = o.northW ?? 0.3
  const corridorW = o.corridorW ?? 0.4
  const nearMin = o.nearMin ?? 3
  const minCross = Math.max(0, o.minCross ?? 0)
  const leadTicks = o.leadTicks ?? 90
  const leadW = o.leadW ?? 0.8
  const preferCell = o.preferCell ?? -1
  const preferBonus = o.preferBonus ?? 0
  const excludeCell = o.excludeCell ?? -1
  const from = tankCell(player)
  const walk = walkDistField(world.tileMap, from, Math.max(1, maxWalk))
  const reach = spawnTopReachCols(world)
  const minC = Math.max(0, from.col - maxWalk)
  const maxC = Math.min(GRID - 2, from.col + maxWalk)
  const minR = Math.max(0, from.row - maxWalk)
  const maxR = Math.min(GRID - 2, from.row + maxWalk)

  interface Cand {
    c: number
    r: number
    steps: number
    pre: number
    northVal: number
    cor: number
  }
  const cands: Cand[] = []
  for (let r = minR; r <= maxR; r++) {
    for (let c = minC; c <= maxC; c++) {
      const idx = r * 25 + c
      if (idx === excludeCell) continue
      if (o.excludeCells && o.excludeCells.includes(idx)) continue
      if (
        o.excludeCoveredByPlayer &&
        c >= from.col &&
        c <= from.col + 1 &&
        r >= from.row &&
        r <= from.row + 1
      )
        continue
      if (o.noSouthPull && r > from.row + 1) continue
      const steps = walk[idx]!
      if (steps < 0 || steps > maxWalk) continue
      const db = Math.abs(c - BASE_POS.col) + Math.abs(r - BASE_POS.row)
      if (db < minBase || db > o.maxBase) continue
      if (!isPassable(world.tileMap, c, r, false)) continue
      if (!duelOkAtCell(world, player, c, r, tanks)) continue
      // R1（用户 2026-12-28）：SHOOT 选位原则上不选敌车当前前进方向走廊格。
      if (inEnemyAdvancePath(c * CELL, r * CELL, CELL * 2, CELL * 2, tanks)) continue
      let near = 999
      let alignClear = 0
      const grid = world.tileMap.grid
      const isWall = (ch: string): boolean =>
        ch === 'brick' || ch === 'steel' || ch === 'water' || ch === 'base'
      for (let i = 0; i < tanks.length; i++) {
        const t = tanks[i]!
        if (!t.alive || t.allegiance !== 'enemy' || (t.spawnTimer ?? 0) > 0) continue
        const tc = centerCell(t)
        const dc = Math.abs(tc.col - c)
        const dr = Math.abs(tc.row - r)
        const d = dc + dr
        if (d < near) near = d
        // 轻量可见对齐：先要求方位对齐（南北向要求列差≤1、东西向要求行差≤1），再沿带宽扫墙。
        let okDir = false
        if (dr >= dc || dc <= 1) {
          if (tc.row < r && dc <= 1) {
            okDir = true
            for (let rr = r - 1; rr >= tc.row; rr--) {
              if (isWall(grid[rr]![c]!) || isWall(grid[rr]![c + 1]!)) {
                okDir = false
                break
              }
            }
          } else if (tc.row > r + 1 && dc <= 1) {
            okDir = true
            for (let rr = r + 2; rr <= tc.row; rr++) {
              if (isWall(grid[rr]![c]!) || isWall(grid[rr]![c + 1]!)) {
                okDir = false
                break
              }
            }
          }
        }
        if (!okDir && dc > 1) {
          if (tc.col < c && dr <= 1) {
            okDir = true
            for (let cc = c - 1; cc >= tc.col; cc--) {
              if (isWall(grid[r]![cc]!) || isWall(grid[r + 1]![cc]!)) {
                okDir = false
                break
              }
            }
          } else if (tc.col > c + 1 && dr <= 1) {
            okDir = true
            for (let cc = c + 2; cc <= tc.col; cc++) {
              if (isWall(grid[r]![cc]!) || isWall(grid[r + 1]![cc]!)) {
                okDir = false
                break
              }
            }
          }
        }
        if (okDir) alignClear++
      }
      if (near < nearMin) continue
      const nk = northLaneKind(world, c, r)
      const steelV = o.northSteelVal ?? -1
      const northVal =
        nk === 'clear'
          ? 1
          : nk === 'brick'
            ? o.northDirect
              ? (o.brickNorthVal ?? 0.6)
              : 0.6
            : steelV
      const cor =
        (c > 0 && reach[c - 1] === 1) ||
        reach[c] === 1 ||
        (c + 1 < reach.length && reach[c + 1] === 1)
          ? 1
          : 0
      const pre =
        alignClear +
        northW * northVal +
        corridorW * cor -
        stepW * steps +
        (idx === preferCell ? preferBonus : 0)
      cands.push({ c, r, steps, pre, northVal, cor })
    }
  }
  if (cands.length === 0) return null
  cands.sort((a, b) => b.pre - a.pre || a.steps - b.steps || a.r * 25 + a.c - (b.r * 25 + b.c))
  const shortlist = cands.slice(0, Math.max(1, Math.floor(o.shortlistN ?? 24)))
  if (preferCell >= 0 && !shortlist.some((x) => x.r * 25 + x.c === preferCell)) {
    const pc = cands.find((x) => x.r * 25 + x.c === preferCell)
    if (pc) shortlist.push(pc)
  }
  let best: { cell: number; expect: number; score: number; steps: number } | null = null
  for (const cd of shortlist) {
    const los = evalStanceLosAt(world, player, tanks, cd.c * CELL, cd.r * CELL, leadTicks, leadW)
    if (los.value < o.minValue) continue
    if (minCross > 0 && los.cross < minCross) continue
    const cellIdx = cd.r * 25 + cd.c
    const upLosW = o.upLosW ?? 0
    const score =
      upLosW > 0
        ? los.upValue * upLosW +
          (los.value - los.upValue) * (o.sideLosW ?? 1) -
          stepW * cd.steps +
          northW * cd.northVal +
          corridorW * cd.cor +
          (cellIdx === preferCell ? preferBonus : 0)
        : o.northDirect
          ? los.value -
            stepW * cd.steps +
            northW * cd.northVal +
            corridorW * cd.cor +
            (cellIdx === preferCell ? preferBonus : 0)
          : los.value -
            stepW * cd.steps +
            0.4 * northW * cd.northVal +
            0.3 * corridorW * cd.cor +
            (cellIdx === preferCell ? preferBonus : 0)
    if (
      !best ||
      score > best.score + 1e-9 ||
      (Math.abs(score - best.score) <= 1e-9 &&
        (cd.steps < best.steps || (cd.steps === best.steps && cellIdx < best.cell)))
    ) {
      best = { cell: cellIdx, expect: los.value, score, steps: cd.steps }
    }
  }
  return best ? { cell: best.cell, expect: best.expect, score: best.score } : null
}
