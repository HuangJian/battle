/**
 * predict/duel-timing.ts — 枪口弹带逃逸 / 热弹带回踩护栏的纯几何原语。
 *
 * 只读 World、零 RNG、热路径不在栈上分配数组/对象（AGENTS §14）。
 * 物理口径：
 *   · 炮口弹带中心偏移 = 车半宽（16px），弹宽 6px，车宽 32px ⇒ 单车弹带覆盖的车体左上区间
 *     宽度为 38px，两侧真正无覆盖的位置由 `enemyLaneCoversBox` 精确判定（含地形遮挡与 16px 步进）；
 *   · 引擎沿横向移动时把 y snap 到 16 倍数、沿纵向移动时把 x snap 到 16 倍数（snapPerp）。
 */
import {
  BULLET,
  CELL,
  FIELD,
  GRID,
  TICK_MS,
  type Direction,
  RESPAWN_SHIELD_MS,
} from '../../../constants'
import type { World } from '../../../game/World'
import type { Tank } from '../../../types'
import { DIR_VECTORS } from '../../../utils/direction'
import { laneAhead } from '../core/seal'
import { baseInLine, isShielded, pixelMoveBlocked } from '../core/grid'
import { nextShotSpeed, shotSpawnAtX, shotSpawnAtY } from '../core/shot-model'
import { turnWillCommit } from '../../../utils/turn-gate'
import {
  LANE_DUEL_ALIGN_HOLD_MAX,
  LANE_DUEL_ALIGN_HORIZON,
  LANE_DUEL_ALIGN_MAX_TICKS,
  LANE_DUEL_ALIGN_MIN_OVERLAP,
  OPPOSITE,
  TURN_HOLD_TICKS,
} from '../contracts/tuning'
import { enemyLaneCoversBox } from './threat'
import { fireRateNotSlower, soloDuelAdvantage } from './stance-eval'
import { muzzleOf, shootClassAt } from './lead'

/** 离敌车下一次冷却就绪还有几拍（与 threat.ts 内 fireReadyInTicks 同口径）。 */
function enemyFireReadyLeft(world: World, e: Tank): number {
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

/** P8a 登记 scratch：横移落点坐标（2 元素），每次调用即用即弃。 */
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
    if (!e.alive || e.allegiance !== 'enemy' || e.spawnTimer > 0) continue
    // 原「power」口径改为「开火比玩家快」（用户口径 2026-12-28）：压制规避只看射速，
    // 未来 mod 改数值/加类型自动跟随；power 只是当前射速最快的那类。
    if (fireRateNotSlower(player, e)) continue
    // 只对「南下」的该类敌车生效（用户口径：等对方南下越过后再侧击）；横走/北上不触发。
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
    if (!e.alive || e.allegiance !== 'enemy' || e.spawnTimer > 0) continue
    if (fireRateNotSlower(player, e)) continue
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
      if (!e.alive || e.allegiance !== 'enemy' || e.spawnTimer > 0) continue
      if (fireRateNotSlower(player, e)) continue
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

// ---------------------------------------------------------------- 对枪预对齐与转向时机（s28-t106 W2）

/** 模拟单次同时追踪的在飞/预测弹丸数上限（超出只取离玩家最近的 N 颗）。 */
const DUEL_SIM_MAX_BULLETS = 16

/** P8a 登记 scratch：对枪模拟的实弹/预测弹缓冲与工作体，每次模拟开头重写、不跨调用读取。 */
const _rbX = new Float64Array(DUEL_SIM_MAX_BULLETS)
const _rbY = new Float64Array(DUEL_SIM_MAX_BULLETS)
const _rbVX = new Float64Array(DUEL_SIM_MAX_BULLETS)
const _rbVY = new Float64Array(DUEL_SIM_MAX_BULLETS)

const _sbX = new Float64Array(DUEL_SIM_MAX_BULLETS)
const _sbY = new Float64Array(DUEL_SIM_MAX_BULLETS)
const _sbVX = new Float64Array(DUEL_SIM_MAX_BULLETS)
const _sbVY = new Float64Array(DUEL_SIM_MAX_BULLETS)
const _sbT0 = new Int32Array(DUEL_SIM_MAX_BULLETS)
const _sbTeam = new Uint8Array(DUEL_SIM_MAX_BULLETS) // 1=enemy, 0=player
const _sbAlive = new Uint8Array(DUEL_SIM_MAX_BULLETS)

interface GroundBody {
  x: number
  y: number
  dir: Direction
  prevMoveDir: Direction
  lastTurnMs: number
  w: number
  h: number
}

const _body: GroundBody = { x: 0, y: 0, dir: 'up', prevMoveDir: 'up', lastTurnMs: 0, w: 32, h: 32 }
const _pre: GroundBody = { x: 0, y: 0, dir: 'up', prevMoveDir: 'up', lastTurnMs: 0, w: 32, h: 32 }

function roundCell16(v: number): number {
  return Math.round(v / CELL) * CELL
}

function tankBoxAt(
  allTanks: readonly Tank[],
  selfId: number,
  w: number,
  h: number,
  x: number,
  y: number,
): boolean {
  for (let i = 0; i < allTanks.length; i++) {
    const o = allTanks[i]!
    if (o.id === selfId || !o.alive || o.isDecoy) continue
    if (x >= o.x + o.w || x + w <= o.x || y >= o.y + o.h || y + h <= o.y) continue
    return true
  }
  return false
}

/** 非冰地面单拍移动（applyTurnCooldown + 垂直轴 snap + attemptMove），结束后 b.dir === b.prevMoveDir。 */
function groundStep(
  world: World,
  allTanks: readonly Tank[],
  selfId: number,
  b: GroundBody,
  cmd: Direction | null,
  speed: number,
  canBoat: boolean,
  nowMs: number,
  turnCd: number,
): void {
  let moving = cmd !== null
  if (cmd !== null) b.dir = cmd
  if (turnCd > 0 && b.dir !== b.prevMoveDir) {
    if (nowMs - b.lastTurnMs < turnCd) {
      b.dir = b.prevMoveDir
      moving = false
    } else {
      b.prevMoveDir = b.dir
      b.lastTurnMs = nowMs
    }
  }
  if (!moving) return
  const dx = b.dir === 'left' ? -1 : b.dir === 'right' ? 1 : 0
  const dy = b.dir === 'up' ? -1 : b.dir === 'down' ? 1 : 0
  if (dx !== 0) b.y = roundCell16(b.y)
  else b.x = roundCell16(b.x)
  const nx = b.x + dx * speed
  const ny = b.y + dy * speed
  if (nx < 0 || ny < 0 || nx + b.w > FIELD || ny + b.h > FIELD) {
    if (dx !== 0) b.x = dx < 0 ? 0 : FIELD - b.w
    else b.y = dy < 0 ? 0 : FIELD - b.h
    return
  }
  if (world.rectHitsTerrain(nx, ny, b.w, b.h, canBoat)) {
    if (dx !== 0) b.x = roundCell16(b.x)
    else b.y = roundCell16(b.y)
    return
  }
  if (tankBoxAt(allTanks, selfId, b.w, b.h, nx, ny)) return
  b.x = nx
  b.y = ny
}

/** 6×6 子弹盒是否撞地形（brick/steel/base/越界；返回 2 = 撞基地本体，供我方弹禁打自家基地判定）。 */
function bulletTerrainCode(world: World, bx: number, by: number): number {
  if (bx < 0 || by < 0 || bx + BULLET > FIELD || by + BULLET > FIELD) return 1
  const c0 = Math.floor(bx / CELL)
  const c1 = Math.floor((bx + BULLET - 1) / CELL)
  const r0 = Math.floor(by / CELL)
  const r1 = Math.floor((by + BULLET - 1) / CELL)
  let code = 0
  for (let r = r0; r <= r1; r++) {
    for (let c = c0; c <= c1; c++) {
      const t = c < 0 || r < 0 || c >= GRID || r >= GRID ? 'steel' : world.tileMap.grid[r]![c]!
      if (t === 'base') return 2
      if (t === 'brick' || t === 'steel') code = 1
    }
  }
  return code
}

function boxesOverlap(ax: number, ay: number, bx: number, by: number): boolean {
  return ax < bx + BULLET && ax + BULLET > bx && ay < by + BULLET && ay + BULLET > by
}

function hullOverlapsBullet(
  px: number,
  py: number,
  pw: number,
  ph: number,
  bx: number,
  by: number,
): boolean {
  return bx < px + pw && bx + BULLET > px && by < py + ph && by + BULLET > py
}

/**
 * 模拟「前 alignTicks 拍沿 alignDir 移动、随后原地等 holdTicks 拍、在第 tFire=alignTicks+holdTicks 拍
 * 转向 faceDir 并开火，之后按 TURN_HOLD_TICKS 沿 faceDir 行进」的完整双方弹丸交互。
 * 逐拍复刻引擎顺序：玩家输入/tryFire 转向裁决（冷却拒绝则本拍不射）→ 敌车预测开火 → 玩家移动 → 子弹数组顺序
 * 逐个「移动→地形→撞坦克→弹弹对消」。返回 true = 安全且有效：
 * 全程玩家未中弹，且计划开火确实发出、未打中自家基地；`requireNeutralize` 为 true 时还要求对消了敌弹
 * 或击杀了目标（对齐计划用）；为 false 时只要全程未中弹即可（用于评估「立即照开是否其实已经安全」）。
 */
function simLaneDuelShot(
  world: World,
  player: Tank,
  enemy: Tank,
  allTanks: readonly Tank[],
  nReal: number,
  faceDir: Direction,
  alignDir: Direction,
  alignTicks: number,
  holdTicks: number,
  efTick: number,
  eVX: number,
  eVY: number,
  eBulletSpeed: number,
  requireNeutralize: boolean,
): boolean {
  const tFire = alignTicks + holdTicks
  const horizon = Math.max(LANE_DUEL_ALIGN_HORIZON, tFire + 36)
  const nowBase = world.frame * TICK_MS
  const turnCd = world.rules?.turnCooldownMs ?? 0
  const speed = Math.max(0.5, player.speed)
  const canBoat = (player.boatTimer ?? 0) > 0
  const myBS = player.bulletSpeed > 0.1 ? player.bulletSpeed : 4

  _body.x = player.x
  _body.y = player.y
  _body.w = player.w
  _body.h = player.h
  _body.dir = player.dir
  _body.prevMoveDir = player.prevMoveDir ?? player.dir
  _body.lastTurnMs = player.lastTurnMs ?? -1_000_000_000

  // 槽位安排：已有敌弹在最前（与 world.bullets 顺序一致）；两个新弹槽按出生先后排列（同拍敌 AI 后于玩家输入）。
  const hasPred = efTick >= 0
  let playerSlot: number
  let predSlot: number
  const totalSlots = nReal + 1 + (hasPred ? 1 : 0)
  if (hasPred && efTick <= tFire) {
    predSlot = nReal
    playerSlot = nReal + 1
  } else {
    playerSlot = nReal
    predSlot = hasPred ? nReal + 1 : -1
  }
  for (let i = 0; i < nReal; i++) {
    _sbX[i] = _rbX[i]!
    _sbY[i] = _rbY[i]!
    _sbVX[i] = _rbVX[i]!
    _sbVY[i] = _rbVY[i]!
    _sbT0[i] = 0
    _sbTeam[i] = 1
    _sbAlive[i] = 1
  }
  _sbAlive[playerSlot] = 0
  _sbT0[playerSlot] = tFire
  _sbTeam[playerSlot] = 0
  _sbVX[playerSlot] = faceDir === 'left' ? -myBS : myBS
  _sbVY[playerSlot] = 0
  if (predSlot >= 0) {
    _sbAlive[predSlot] = 0
    _sbT0[predSlot] = efTick
    _sbTeam[predSlot] = 1
  }

  let simEnemyHp = enemy.hp
  let enemyAlive = true
  let cancelled = false
  let killedEnemy = false
  let shotFired = false
  const faceDX = faceDir === 'left' ? -1 : 1
  const enemyFireDir: Direction = OPPOSITE[faceDir]
  const predVX = faceDX * -eBulletSpeed // 朝玩家方向飞：faceDir 向左 ⇒ 敌弹向右（-faceDX）
  const predVY = 0

  for (let t = 0; t <= horizon; t++) {
    const nowMs = nowBase + t * TICK_MS
    const pxPre = _body.x
    const pyPre = _body.y

    // 玩家本拍移动请求
    let req: Direction | null = null
    if (t < alignTicks) req = alignDir
    else if (t === tFire) req = faceDir
    else if (t > tFire && t < tFire + TURN_HOLD_TICKS) req = faceDir

    groundStep(world, allTanks, player.id, _body, req, speed, canBoat, nowMs, turnCd)

    if (t === tFire) {
      if (_body.dir !== faceDir) return false // 转向被冷却拒绝 ⇒ tryFire 取消这一枪
      if (nowMs - (player.lastFire ?? -1_000_000_000) < (player.nextFireInterval ?? 0)) return false
      _sbX[playerSlot] = shotSpawnAtX(pxPre, player.w, faceDir)
      _sbY[playerSlot] = shotSpawnAtY(pyPre, player.h, faceDir)
      _sbAlive[playerSlot] = 1
      shotFired = true
    }

    // 预测敌车下一发（在敌车 AI 步出生，先于子弹推进）
    if (predSlot >= 0 && t === efTick && enemyAlive) {
      const exPre = enemy.x + eVX * t
      const eyPre = enemy.y + eVY * t
      _sbX[predSlot] = shotSpawnAtX(exPre, enemy.w, enemyFireDir)
      _sbY[predSlot] = shotSpawnAtY(eyPre, enemy.h, enemyFireDir)
      _sbVX[predSlot] = predVX
      _sbVY[predSlot] = predVY
      _sbAlive[predSlot] = 1
    }

    // updateBullets：按槽位（= 数组创建顺序）逐个处理
    for (let s = 0; s < totalSlots; s++) {
      if (!_sbAlive[s] || _sbT0[s]! > t) continue
      _sbX[s] = _sbX[s]! + _sbVX[s]!
      _sbY[s] = _sbY[s]! + _sbVY[s]!
      const bx = _sbX[s]!
      const by = _sbY[s]!
      const tc = bulletTerrainCode(world, bx, by)
      if (tc !== 0) {
        if (_sbTeam[s] === 0 && tc === 2) return false // 我方弹打中自家基地 ⇒ 否决该计划
        _sbAlive[s] = 0
        continue
      }
      if (_sbTeam[s] === 1) {
        // 敌弹撞玩家（含 simulate 中玩家已移位后的车体）
        if (hullOverlapsBullet(_body.x, _body.y, player.w, player.h, bx, by)) {
          return false
        }
      } else {
        // 我方弹撞目标敌车
        if (
          enemyAlive &&
          bx < enemy.x + eVX * (t + 1) + enemy.w &&
          bx + BULLET > enemy.x + eVX * (t + 1) &&
          by < enemy.y + eVY * (t + 1) + enemy.h &&
          by + BULLET > enemy.y + eVY * (t + 1)
        ) {
          simEnemyHp -= player.damage
          _sbAlive[s] = 0
          if (simEnemyHp <= 0) {
            enemyAlive = false
            killedEnemy = true
          }
          continue
        }
      }
      // bulletHitsBullet（对向阵营、6×6 AABB）
      for (let o = 0; o < totalSlots; o++) {
        if (o === s || !_sbAlive[o] || _sbT0[o]! > t) continue
        if (_sbTeam[o] === _sbTeam[s]) continue
        if (boxesOverlap(bx, by, _sbX[o]!, _sbY[o]!)) {
          _sbAlive[o] = 0
          _sbAlive[s] = 0
          if (_sbTeam[s] === 0) cancelled = true
          break
        }
      }
    }
  }

  if (!shotFired) return false
  if (requireNeutralize) return cancelled || killedEnemy
  return true
}

/** P8a 登记 scratch：规划成功时复用返回对象（调用方只读 `.dir`）。 */
const _laneAlignPlan = { dir: 'up' as Direction }

/**
 * 火力优势下的对枪预对齐规划（hard-s28-t106 问题2 用户口径：player 有火力优势时合理计算转向时机，
 * 使转向后与目标对齐弹道以对枪抵消伤害）。
 *
 * 只在「当前错位弹带立即转向开火会让敌方下一发/在飞弹打中我方」且「先沿垂直车道对齐几拍再开火能
 * 实际对消敌弹（或击杀敌车）且我方不受击」时返回非 null（对齐方向 `dir`，调用方本拍只走位不开火）。
 * 一旦回到弹带重叠 ≥ `LANE_DUEL_ALIGN_MIN_OVERLAP` 的位置即返回 null，交回原 `tryDirectFire` 立即开火。
 */
export function planLaneDuelAlign(
  world: World,
  player: Tank,
  enemy: Tank | null | undefined,
  faceDir: Direction,
): { dir: Direction } | null {
  if (!enemy || world.state !== 'playing' || !player.alive || !enemy.alive) return null
  if (faceDir !== 'left' && faceDir !== 'right') return null
  if (isShielded(player) || (enemy.shieldTimer ?? 0) > 0) return null
  if (world.freezeTimer > 0 || world.empTimer > 0) return null
  if (world.isTankOnIce(player)) return null // 冰面惯性不属于本窄门（地面弹道对齐）
  if (player.spawnTimer > 0 || enemy.spawnTimer > 0) return null
  if (enemy.allegiance !== 'enemy') return null
  // 敌车已正对己方这条车道（对向），且就在我方面向的一侧。
  if (enemy.dir !== OPPOSITE[faceDir]) return null
  if ((faceDir === 'left' && enemy.x >= player.x) || (faceDir === 'right' && enemy.x <= player.x))
    return null
  if (!soloDuelAdvantage(world, player, enemy)) return null
  // 致命换血门：只有「挨这一发敌弹就会死」（hp <= enemy.damage）时才值得放弃当前开火解去对齐对消；
  // 血量扛得住一发的常规交火按火力优势直接交换伤害往往更优（防对齐打断正常对射节奏）。
  if (player.hp > enemy.damage) return null
  if (!fireReadyAt(world, player) || !turnWillCommit(world, player, faceDir)) return null

  const myBandY = shotSpawnAtY(player.y, player.h, faceDir)
  const enemyBandY = shotSpawnAtY(enemy.y, enemy.h, faceDir)
  const overlapNow = BULLET - Math.abs(myBandY - enemyBandY)
  if (overlapNow >= LANE_DUEL_ALIGN_MIN_OVERLAP) return null // 已对齐可消 ⇒ 立即交回原开火

  // 预收集需要在模拟里跟踪的在飞敌弹（离玩家近的优先，最多 N 颗；零分配索引选择）。
  const tanks = world.allTanks
  const bullets = world.bullets
  let nReal = 0
  const pCx = player.x + player.w / 2
  const pCy = player.y + player.h / 2
  for (let i = 0; i < bullets.length && nReal < DUEL_SIM_MAX_BULLETS - 2; i++) {
    const b = bullets[i]!
    if (!b.alive || b.isPlayer || b.allegiance !== 'enemy') continue
    // 只收在玩家前方、朝玩家一侧飞或距离不远的弹；过远/背向弹由常规 evade 处理
    const dx = b.x - pCx
    const dy = b.y - pCy
    if (dx * dx + dy * dy > 260 * 260) continue
    const v = DIR_VECTORS[b.dir]
    _rbX[nReal] = b.x
    _rbY[nReal] = b.y
    _rbVX[nReal] = v.dx * (b.speed > 0.1 ? b.speed : 4)
    _rbVY[nReal] = v.dy * (b.speed > 0.1 ? b.speed : 4)
    nReal++
  }

  // 敌车预测开火拍（0-based tick 索引）：fireTimer 每拍在敌 AI 开头减 TICK_MS。
  const en = enemyNextFireTicks(world, enemy)
  const efTick = Math.max(0, en - 1)
  const eVX = DIR_VECTORS[enemy.dir].dx * Math.max(0.5, enemy.speed)
  const eVY = DIR_VECTORS[enemy.dir].dy * Math.max(0.5, enemy.speed)
  const eBS = nextShotSpeed(world, enemy)

  const alignDir: Direction = player.y + player.h / 2 - BULLET / 2 < enemyBandY ? 'down' : 'up'

  // 1) 先看「现在就开（仅按原 tryDirectFire 走位）」是否其实不会挨打；不挨打就不干预。
  const fireNowSafe = simLaneDuelShot(
    world,
    player,
    enemy,
    tanks,
    nReal,
    faceDir,
    alignDir,
    0,
    0,
    efTick,
    eVX,
    eVY,
    eBS,
    false,
  )
  if (fireNowSafe) return null

  // 2) 枚举预对齐拍数 a 与到位后等待 d：选「能在弹带重叠 ≥ 门限的位置开火、且实际对消/击杀并不挨打」
  //    的最快 tFire = a + d 计划。每个候选只返回第一拍动作（沿 alignDir 走位）。
  const targetPy = enemy.y + (enemy.h - player.h) / 2
  const turnCd = world.rules?.turnCooldownMs ?? 0
  const nowBase = world.frame * TICK_MS
  const canBoat = (player.boatTimer ?? 0) > 0
  const speed = Math.max(0.5, player.speed)

  let bestFire = Infinity
  for (let a = 1; a <= LANE_DUEL_ALIGN_MAX_TICKS; a++) {
    if (a >= bestFire) break
    // 先单独推 a 拍玩家位移（无子弹开销），初筛弹带重叠与转向可达。
    _pre.x = player.x
    _pre.y = player.y
    _pre.w = player.w
    _pre.h = player.h
    _pre.dir = player.dir
    _pre.prevMoveDir = player.prevMoveDir ?? player.dir
    _pre.lastTurnMs = player.lastTurnMs ?? -1_000_000_000
    for (let t = 0; t < a; t++) {
      groundStep(
        world,
        tanks,
        player.id,
        _pre,
        alignDir,
        speed,
        canBoat,
        nowBase + t * TICK_MS,
        turnCd,
      )
    }
    const myBandA = shotSpawnAtY(_pre.y, player.h, faceDir)
    if (BULLET - Math.abs(myBandA - enemyBandY) < LANE_DUEL_ALIGN_MIN_OVERLAP) continue
    if (Math.abs(_pre.y - targetPy) > CELL) continue // 尚未贴近目标车道中心带（防跨格早停）

    const maxD = Math.min(LANE_DUEL_ALIGN_HOLD_MAX, 26 - a)
    for (let d = 0; d <= maxD; d++) {
      const tFire = a + d
      if (tFire >= bestFire) break
      // 转向能否在 tFire 提交（hold 期间不转向、lastTurnMs 不变，纯闭式判据）。
      if (
        turnCd > 0 &&
        faceDir !== _pre.prevMoveDir &&
        nowBase + tFire * TICK_MS - _pre.lastTurnMs < turnCd
      ) {
        continue
      }
      const ok = simLaneDuelShot(
        world,
        player,
        enemy,
        tanks,
        nReal,
        faceDir,
        alignDir,
        a,
        d,
        efTick,
        eVX,
        eVY,
        eBS,
        true,
      )
      if (ok) {
        bestFire = tFire
        break // 该 a 下最小可行 d 已找到，d 继续增大只会更晚
      }
    }
  }

  if (!Number.isFinite(bestFire)) return null
  _laneAlignPlan.dir = alignDir
  return _laneAlignPlan
}

function fireReadyAt(world: World, player: Tank): boolean {
  const iv = player.nextFireInterval ?? 0
  if (!(iv > 0)) return true
  return world.frame * TICK_MS - (player.lastFire ?? -1_000_000_000) >= iv
}

/**
 * 护盾 HUNT 正面对峙错开半格（用户口径 2026-12-29 hard-s03 问题2）——横向挪位期开火留到挪完再打：
 * 完全对齐炮口会让双方 6px 弹流同线对撞抵消（护盾期浪费输出），错开半格（CELL/2=8px）使双方弹带
 * 分开而己方弹带仍落在敌车体内，护盾吸收对方交换伤害。
 * 未到位（仍需横移）时只返回横移方向并暂不射门（由调用方置 firing=false）；一旦到达偏移位
 * （与敌弹带脱开且弹带仍能打进敌车体）立即返回 null 完全交回 drive/tryDirectFire，不锁朝向不抢开火。
 */
export function shieldHalfOffsetStep(
  world: World,
  player: Tank,
  enemy: Tank | undefined,
): Direction | null {
  if (!player.isPlayer || (player.shieldTimer ?? 0) <= RESPAWN_SHIELD_MS || world.freezeTimer > 0)
    return null
  if (!enemy || !enemy.alive || enemy.allegiance !== 'enemy' || enemy.spawnTimer > 0) return null
  const v = DIR_VECTORS[enemy.dir]
  const vertical = v.dx === 0
  const pcx = player.x + player.w / 2
  const pcy = player.y + player.h / 2
  const ecx = enemy.x + enemy.w / 2
  const ecy = enemy.y + enemy.h / 2
  const facingMe = vertical ? (pcy - ecy) * v.dy : (pcx - ecx) * v.dx
  if (facingMe <= 0) return null
  const cur = vertical ? player.x : player.y
  const base = vertical ? enemy.x : enemy.y
  if (Math.abs(cur - base) > 20) return null
  const axisDist = vertical ? Math.abs(enemy.y - player.y) : Math.abs(enemy.x - player.x)
  if (axisDist <= player.w || axisDist > 14 * CELL) return null
  const faceDir: Direction = vertical
    ? enemy.y < player.y
      ? 'up'
      : 'down'
    : enemy.x < player.x
      ? 'left'
      : 'right'
  const m = muzzleOf(player, faceDir)
  if (shootClassAt(world, m.x, m.y, faceDir, player) !== 'shoot') return null
  if (baseInLine(world, player, faceDir)) return null

  // 判断「当前车体位置作为射击位」是否已满足脱开敌弹带且弹带命中敌车体：
  // 用 position x/y 计算对应 muzzle 弹带（与引擎 tryFire 出生公式一致：中心 ± BULLET/2）。
  const bandLAt = (pos: number): number => pos + (vertical ? player.w : player.h) / 2 - BULLET / 2
  const eBandL = vertical ? enemy.x + enemy.w / 2 - BULLET / 2 : enemy.y + enemy.h / 2 - BULLET / 2
  const eBodyL = vertical ? enemy.x : enemy.y
  const eBodyW = vertical ? enemy.w : enemy.h
  const bandOk = (pos: number): boolean => {
    const l = bandLAt(pos)
    const clearEnemyBand = l >= eBandL + BULLET + 2 || l + BULLET <= eBandL - 2
    const hitBody = l < eBodyL + eBodyW - 3 && l + BULLET > eBodyL + 3
    return clearEnemyBand && hitBody
  }
  if (bandOk(cur)) return null

  const half = CELL / 2
  const tPos = base + half
  const tNeg = base - half
  const dPos = Math.abs(cur - tPos)
  const dNeg = Math.abs(cur - tNeg)
  const first = dNeg < dPos ? tNeg : tPos
  const second = dNeg < dPos ? tPos : tNeg
  const negDir: Direction = vertical ? 'left' : 'up'
  const posDir: Direction = vertical ? 'right' : 'down'
  const feasible = (t: number): Direction | null => {
    if (!bandOk(t)) return null
    const dd = t - cur
    if (Math.abs(dd) <= 1.2) return null
    const latDir: Direction = dd > 0 ? posDir : negDir
    if (pixelMoveBlocked(world, player, latDir, Math.min(2, Math.abs(dd)))) return null
    return latDir
  }
  const r1 = feasible(first)
  if (r1 !== null) return r1
  return feasible(second)
}
