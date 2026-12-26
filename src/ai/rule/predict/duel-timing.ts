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
): Direction | null {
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
      if (muzzleCoverCountAt(world, player, _stepScratch[0]!, _stepScratch[1]!, maxCells) === 0) {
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
