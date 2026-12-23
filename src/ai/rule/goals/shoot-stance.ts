/**
 * goals/shoot-stance.ts — SHOOT 站位选择器（plan P4 B3；从 `goal-shoot.ts` 迁出）。
 *
 * 只回答「站哪」（选位/拦截位/狙击位/小挪/覆盖/对枪炮口）；SHOOT 目标价值留在 `goal-shoot.ts`。
 * `goal-shoot.ts` 保留重导出兼容旧 import（tools/tests 无需改动）。
 * 纯函数、只读 World、零 RNG。
 */
import { BASE_POS, CELL, DIR_VECTORS } from '../../../constants'
import type { World } from '../../../game/World'
import type { Tank } from '../../../types'
import { isPassable } from '../../../utils/grid-search'
import { walkDistField } from '../core/distance-field'
import { vertexForCell } from './freeze-goals'
import { centerCell, isShielded, tankCell } from '../core/grid'
import { SHOOT_DIRS, dBaseOf, northLaneClear } from '../core/goal-geom'
import { enemyLaneCoversBox } from '../predict/threat'
import { shootClassAt } from '../predict/lead'
import { predictHitTickAt } from '../core/shot-model'
import {
  buildStanceContext,
  duelOkAtCell,
  expectAtCell,
  shootTickAt,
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
export interface InterceptSpot {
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
    // power 车不打（A/B 2026-12-13：把它算成对枪，接管臂 75→66 胜、命尽 20→27）。
    if (t.kind === 'power') {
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
