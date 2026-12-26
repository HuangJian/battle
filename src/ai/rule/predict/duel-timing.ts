/**
 * predict/duel-timing.ts — 枪口弹带逃逸 / 热弹带回踩护栏的纯几何原语。
 *
 * 只读 World、零 RNG、热路径不在栈上分配数组/对象（AGENTS §14）。
 * 物理口径：
 *   · 炮口弹带中心偏移 = 车半宽（16px），弹宽 6px，车宽 32px ⇒ 单车弹带覆盖的车体左上区间
 *     宽度为 38px，两侧真正无覆盖的位置由 `enemyLaneCoversBox` 精确判定（含地形遮挡与 16px 步进）；
 *   · 引擎沿横向移动时把 y snap 到 16 倍数、沿纵向移动时把 x snap 到 16 倍数（snapPerp）。
 */
import { CELL, TICK_MS, type Direction } from '../../../constants'
import type { World } from '../../../game/World'
import type { Tank } from '../../../types'
import { DIR_VECTORS } from '../../../utils/direction'
import { laneAhead } from '../core/seal'
import { pixelMoveBlocked } from '../core/grid'
import { enemyLaneCoversBox } from './threat'

/** 离敌车下一次冷却就绪还有几拍（与 threat.ts 内 fireReadyInTicks 同口径）。 */
export function enemyFireReadyLeft(world: World, e: Tank): number {
  const iv = e.nextFireInterval ?? 0
  if (!(iv > 0)) return 0
  const since = world.frame * TICK_MS - (e.lastFire ?? -9999)
  return since >= iv ? 0 : Math.ceil((iv - since) / TICK_MS)
}

/**
 * 离敌车**下一次开火尝试**还有几拍：优先读 AI 真实的 `aiState.fireTimer`
 * （与 `imminentMuzzleLane` / `readyMuzzleDir` 同口径）；无 AI 状态时退回
 * `lastFire + nextFireInterval` 冷却公式。只读、零分配。
 */
export function enemyNextFireTicks(world: World, e: Tank): number {
  const ft = e.aiState?.fireTimer
  if (ft !== undefined) return ft <= 0 ? 0 : Math.ceil(ft / TICK_MS)
  return enemyFireReadyLeft(world, e)
}

/** 位置 `(x,y)` 的车体被多少辆非基地直射敌车的炮口弹带覆盖（maxCells 格内）。 */
export function muzzleCoverCountAt(
  world: World,
  player: Tank,
  x: number,
  y: number,
  maxCells: number,
): number {
  let n = 0
  const tanks = world.allTanks
  for (let i = 0; i < tanks.length; i++) {
    const e = tanks[i]!
    if (!e.alive || e.allegiance !== 'enemy' || e.spawnTimer > 0) continue
    if (laneAhead(world, e) === 'base') continue
    if (enemyLaneCoversBox(world, e, x, y, player.w, player.h, maxCells)) n += 1
  }
  return n
}

/** 同 `muzzleCoverCountAt`，只数冷却剩余 ≤ readyTicks 的「热」炮口。 */
export function hotMuzzleCoverCountAt(
  world: World,
  player: Tank,
  x: number,
  y: number,
  maxCells: number,
  readyTicks: number,
): number {
  let n = 0
  const tanks = world.allTanks
  for (let i = 0; i < tanks.length; i++) {
    const e = tanks[i]!
    if (!e.alive || e.allegiance !== 'enemy' || e.spawnTimer > 0) continue
    if (laneAhead(world, e) === 'base') continue
    if (enemyFireReadyLeft(world, e) > readyTicks) continue
    if (enemyLaneCoversBox(world, e, x, y, player.w, player.h, maxCells)) n += 1
  }
  return n
}

/** 计算沿 dir 走 dist 像素后的左上坐标（垂直轴按引擎 snap 到 16 倍数；写入 out2 免分配）。 */
function steppedXY(player: Tank, dir: Direction, dist: number, out2: Float64Array): void {
  const v = DIR_VECTORS[dir]
  const sx = v.dx === 0 ? Math.round(player.x / CELL) * CELL : player.x
  const sy = v.dy === 0 ? Math.round(player.y / CELL) * CELL : player.y
  out2[0] = sx + v.dx * dist
  out2[1] = sy + v.dy * dist
}

const _stepScratch = new Float64Array(2)
const _candDirs: Direction[] = ['left', 'right', 'up', 'down']

/**
 * 从当前被敌车炮口弹带覆盖的位置，找「行程最短、能在 maxTravelPx 内到达 0 覆盖口袋」的横移方向。
 * 只取与覆盖炮口轴垂直的方向（避免沿弹带轴前后追弹/横冲过拐角）；
 * 返回 null = 当前未被覆盖，或可行预算内没有 0 覆盖落点。
 */
export function muzzlePocketEscapeDir(
  world: World,
  player: Tank,
  maxCells: number,
  maxTravelPx: number,
  canStep: (dir: Direction) => boolean,
  opts?: { powerClearancePx?: number },
): Direction | null {
  const powerClearancePx = opts?.powerClearancePx ?? 0
  let vCover = false
  let hCover = false
  const tanks = world.allTanks
  for (let i = 0; i < tanks.length; i++) {
    const e = tanks[i]!
    if (!e.alive || e.allegiance !== 'enemy' || e.spawnTimer > 0) continue
    if (laneAhead(world, e) === 'base') continue
    if (!enemyLaneCoversBox(world, e, player.x, player.y, player.w, player.h, maxCells)) continue
    if (e.dir === 'up' || e.dir === 'down') vCover = true
    else hCover = true
  }
  if (!vCover && !hCover) return null

  const speed = Math.max(0.5, player.speed)
  let bestDir: Direction | null = null
  let bestDist = Infinity
  for (let i = 0; i < 4; i++) {
    const d = _candDirs[i]!
    const verticalDir = d === 'up' || d === 'down'
    // 只沿横向躲纵向炮口、沿纵向躲横向炮口；多轴交叉覆盖时都允许。
    if (verticalDir && vCover && !hCover) continue
    if (!verticalDir && hCover && !vCover) continue
    if (!canStep(d)) continue
    for (let dist = speed; dist <= maxTravelPx + 0.001; dist += speed) {
      if (pixelMoveBlocked(world, player, d, dist)) break
      steppedXY(player, d, dist, _stepScratch)
      const sx = _stepScratch[0]!
      const sy = _stepScratch[1]!
      const clearPower =
        powerClearancePx <= 0 ||
        !powerLaneThreatAt(world, player, sx, sy, maxCells, powerClearancePx)
      if (muzzleCoverCountAt(world, player, sx, sy, maxCells) === 0 && clearPower) {
        if (dist < bestDist - 0.001) {
          bestDist = dist
          bestDir = d
        }
        break
      }
    }
  }
  return bestDir
}

/**
 * 玩家位置 `(x,y)` 是否仍处在某辆 **power** 敌车的横向 clearance 危险带内：
 *   · 车体中心到敌车炮口轴线的垂直距离 < clearancePx；
 *   · 玩家在敌车朝向的前方且不超过 maxCells 格；
 *   · 该轴线在玩家所在纵向位置没有被地形挡住（`enemyLaneCoversBox` 探针）。
 * 用于 hard-s34-base-l2-t47 问题2：对无火力优势的 power 要切出火线到安全距离，
 * 并在它仍在前方时禁止走回火线；它南下越过后自动释放。只读、零分配。
 */
function powerLaneBandAt(
  world: World,
  player: Tank,
  x: number,
  y: number,
  maxCells: number,
  clearancePx: number,
  inclusive: boolean,
): boolean {
  const tanks = world.allTanks
  const pcx = x + player.w / 2
  const pcy = y + player.h / 2
  for (let i = 0; i < tanks.length; i++) {
    const e = tanks[i]!
    if (!e.alive || e.allegiance !== 'enemy' || e.spawnTimer > 0 || e.kind !== 'power') continue
    // 只对「南下」power 生效（用户口径：等对方南下越过后再侧击）；横走/北上不触发。
    if (e.dir !== 'down') continue
    if (laneAhead(world, e) === 'base') continue
    const v = DIR_VECTORS[e.dir]
    const vertical = v.dx === 0
    const ecx = e.x + e.w / 2
    const ecy = e.y + e.h / 2
    const perp = vertical ? pcx - ecx : pcy - ecy
    const absPerp = Math.abs(perp)
    if (inclusive ? absPerp > clearancePx : absPerp >= clearancePx) continue
    const coord = vertical ? pcy : pcx
    const front = vertical ? (v.dy > 0 ? e.y + e.h : e.y) : v.dx > 0 ? e.x + e.w : e.x
    const fwd = vertical
      ? v.dy > 0
        ? coord - front
        : front - coord
      : v.dx > 0
        ? coord - front
        : front - coord
    if (fwd <= 0 || fwd > maxCells * CELL + player.h) continue
    const probeX = vertical ? e.x : x
    const probeY = vertical ? y : e.y
    if (!enemyLaneCoversBox(world, e, probeX, probeY, player.w, player.h, maxCells)) continue
    return true
  }
  return false
}

export function powerLaneThreatAt(
  world: World,
  player: Tank,
  x: number,
  y: number,
  maxCells: number,
  clearancePx: number,
): boolean {
  return powerLaneBandAt(world, player, x, y, maxCells, clearancePx, false)
}

/** 玩家是否仍在某辆 power 的前方安全带边界内（含 ==clearance 边界），供撤出后保持等待护栏。 */
export function powerNearAheadAt(
  world: World,
  player: Tank,
  x: number,
  y: number,
  maxCells: number,
  clearancePx: number,
): boolean {
  return powerLaneBandAt(world, player, x, y, maxCells, clearancePx, true)
}

/** 位置 `(x,y)` 的车体是否正被某辆 power 的炮口弹带精确覆盖（含地形遮挡）。 */
export function powerLaneCoversAt(
  world: World,
  player: Tank,
  x: number,
  y: number,
  maxCells: number,
): boolean {
  const tanks = world.allTanks
  for (let i = 0; i < tanks.length; i++) {
    const e = tanks[i]!
    if (!e.alive || e.allegiance !== 'enemy' || e.spawnTimer > 0 || e.kind !== 'power') continue
    if (e.dir !== 'down') continue
    if (laneAhead(world, e) === 'base') continue
    if (enemyLaneCoversBox(world, e, x, y, player.w, player.h, maxCells)) return true
  }
  return false
}

/**
 * 沿 `dir` 前进（采样到 maxDistPx 像素）是否会踏入某辆 power 敌车的炮口弹带。
 * 与 `muzzleCoverCountAt` 精确盒口径一致（含地形遮挡）；供「等 power 南下越过」护栏用。
 */
export function stepEntersPowerLane(
  world: World,
  player: Tank,
  dir: Direction,
  maxCells: number,
  maxDistPx = 20,
): boolean {
  const speed = Math.max(0.5, player.speed)
  const tanks = world.allTanks
  for (let dist = speed; dist <= maxDistPx + 0.001; dist += speed) {
    if (pixelMoveBlocked(world, player, dir, dist)) return false
    steppedXY(player, dir, dist, _stepScratch)
    const sx = _stepScratch[0]!
    const sy = _stepScratch[1]!
    for (let i = 0; i < tanks.length; i++) {
      const e = tanks[i]!
      if (!e.alive || e.allegiance !== 'enemy' || e.spawnTimer > 0 || e.kind !== 'power') continue
      if (e.dir !== 'down') continue
      if (laneAhead(world, e) === 'base') continue
      if (enemyLaneCoversBox(world, e, sx, sy, player.w, player.h, maxCells)) return true
    }
  }
  return false
}

/**
 * 沿 `dir` 前进（采样到 maxDistPx 像素）是否会踏入某辆热炮口（ready ≤ readyTicks）的弹带。
 * 用于「已经站到安全口袋后，不要下一拍又被路径拉回敌炮口下」。
 */
export function stepEntersHotMuzzle(
  world: World,
  player: Tank,
  dir: Direction,
  maxCells: number,
  readyTicks: number,
  maxDistPx = 20,
): boolean {
  const speed = Math.max(0.5, player.speed)
  for (let dist = speed; dist <= maxDistPx + 0.001; dist += speed) {
    if (pixelMoveBlocked(world, player, dir, dist)) return false
    steppedXY(player, dir, dist, _stepScratch)
    if (
      hotMuzzleCoverCountAt(
        world,
        player,
        _stepScratch[0]!,
        _stepScratch[1]!,
        maxCells,
        readyTicks,
      ) > 0
    ) {
      return true
    }
  }
  return false
}
