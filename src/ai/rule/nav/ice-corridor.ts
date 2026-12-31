/**
 * ice-corridor.ts — 冰面横向走廊换轴规划（hard-s28-base-l2-t106 问题1，用户口径：彻底修复冰面移动振荡）。
 *
 * 引擎物理（`SimulationCombat.integrateVelocity` / `attemptMove` / `applyTurnCooldown`）：
 *   1. 轴锁每拍把较小分量清零：只要 `|vy| > |vx|`，`vx` 恒被清 0 不累积。单拍横向增量 `speed*0.35`
 *      要盖过 `0.95*|vy|` 才能换轴 ⇒ 满速纵滑需连续 ~21 拍横向输入，远长于 13 拍 `TURN_HOLD_TICKS`。
 *   2. 换到横轴那一拍先把 `y` snap 到 `round(y/16)*16` 再 `attemptMove`；若 snap 后车身压砖（如基地
 *      环墙 row23），横向位移立即失败、`x` 弹回 16 倍数、`vx` 清 0，下一拍继续顶着同一堵墙。
 *   3. 因此「先垂直预对齐若干拍把 y 送进可横向通行的像素带，再连续按横向」是最短可靠路径。
 *
 * 本模块用与引擎逐拍相同的方程做短视模拟，枚举候选 `(preDir, s)`（前 s 拍按 preDir、之后按 wantH），
 * 选「真正发生横向位移且落点横向跑道净空」所需拍数最少的方案，只返回本拍该按的方向。纯只读 World，
 * 跨调用零状态（`_work` 每次 evalPlan 开头完整覆写）。
 */
import {
  CELL,
  FIELD,
  GRID,
  ICE_ACCEL_TRACTION,
  ICE_DECEL_TRACTION,
  TANK,
  TICK_MS,
  TURN_SENTINEL_MS,
  type Direction,
} from '../../../constants'
import type { World } from '../../../game/World'
import type { Tank } from '../../../types'

/** 预对齐最长拍数（覆盖 12 拍转向冷却 + 几拍纵向微调）。 */
const MAX_PRE_TICKS = 16
/** 单候选总模拟上限（预对齐 ≤16 + 换轴 ≤22，取 48 封顶）。 */
const MAX_SIM_TICKS = 48
/** 横向跑道最小净空（px）。 */
const MIN_RUNWAY_PX = 14
/** 横向跑道检查上限（px）：够交回 A* 继续走即可，不要求一次看清全图。 */
const MAX_RUNWAY_PX = 48

interface PhysBody {
  x: number
  y: number
  vx: number
  vy: number
  w: number
  h: number
  dir: Direction
  prevMoveDir: Direction
  lastTurnMs: number
}

/** P8a 登记 scratch：候选模拟工作体，每次 evalPlan 开头完整覆写。 */
const _work: PhysBody = {
  x: 0,
  y: 0,
  vx: 0,
  vy: 0,
  w: TANK,
  h: TANK,
  dir: 'up',
  prevMoveDir: 'up',
  lastTurnMs: 0,
}

function roundCell(v: number): number {
  return Math.round(v / CELL) * CELL
}

function onIceAt(world: World, x: number, y: number): boolean {
  const c = Math.floor((x + TANK / 2) / CELL)
  const r = Math.floor((y + TANK / 2) / CELL)
  if (c < 0 || r < 0 || c >= GRID || r >= GRID) return false
  return world.tileMap.grid[r]![c] === 'ice'
}

/** 与引擎 `tankHitsTank` 同口径（生成中的坦克也挡路、诱饵不挡、排除自身）。 */
function boxHitsTank(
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

/** 沿 wantH 从 (x,y)（y 已为横轴 snap 后的 16 倍数）检查跑道净空是否够 needPx。 */
function runwayClear(
  world: World,
  allTanks: readonly Tank[],
  player: Tank,
  x: number,
  y: number,
  wantH: Direction,
  needPx: number,
  canBoat: boolean,
): boolean {
  const dx = wantH === 'left' ? -1 : 1
  for (let d = 0; d <= needPx; d += 3) {
    const nx = x + dx * d
    if (nx < 0 || nx + player.w > FIELD || y < 0 || y + player.h > FIELD) return false
    if (world.rectHitsTerrain(nx, y, player.w, player.h, canBoat)) return false
    if (boxHitsTank(allTanks, player.id, player.w, player.h, nx, y)) return false
  }
  return true
}

/** 单拍推进：镜像 `SimulationPlayer`（legacy 输入）+ `applyTurnCooldown` + `integrateVelocity` + `attemptMove`。返回本拍是否沿 x 轴。 */
function advanceBody(
  world: World,
  allTanks: readonly Tank[],
  selfId: number,
  b: PhysBody,
  cmd: Direction | null,
  speed: number,
  canBoat: boolean,
  nowMs: number,
): boolean {
  const turnCd = world.rules?.turnCooldownMs ?? 0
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
  const wantX = moving ? (b.dir === 'left' ? -speed : b.dir === 'right' ? speed : 0) : 0
  const wantY = moving ? (b.dir === 'up' ? -speed : b.dir === 'down' ? speed : 0) : 0
  if (onIceAt(world, b.x, b.y)) {
    const tx = wantX === 0 ? ICE_DECEL_TRACTION : ICE_ACCEL_TRACTION
    const ty = wantY === 0 ? ICE_DECEL_TRACTION : ICE_ACCEL_TRACTION
    b.vx += (wantX - b.vx) * tx
    b.vy += (wantY - b.vy) * ty
    if (wantX === 0 && Math.abs(b.vx) < 0.02) b.vx = 0
    if (wantY === 0 && Math.abs(b.vy) < 0.02) b.vy = 0
  } else {
    b.vx = wantX
    b.vy = wantY
  }
  const axisX = Math.abs(b.vx) >= Math.abs(b.vy)
  if (axisX) b.vy = 0
  else b.vx = 0
  if (b.vx === 0 && b.vy === 0) return false
  if (axisX) b.y = roundCell(b.y)
  else b.x = roundCell(b.x)
  const nx = b.x + b.vx
  const ny = b.y + b.vy
  if (nx < 0 || ny < 0 || nx + b.w > FIELD || ny + b.h > FIELD) {
    if (axisX) {
      b.x = b.vx < 0 ? 0 : FIELD - b.w
      b.vx = 0
    } else {
      b.y = b.vy < 0 ? 0 : FIELD - b.h
      b.vy = 0
    }
    return false
  }
  if (world.rectHitsTerrain(nx, ny, b.w, b.h, canBoat)) {
    if (axisX) {
      b.x = roundCell(b.x)
      b.vx = 0
    } else {
      b.y = roundCell(b.y)
      b.vy = 0
    }
    return false
  }
  if (boxHitsTank(allTanks, selfId, b.w, b.h, nx, ny)) {
    if (axisX) b.vx = 0
    else b.vy = 0
    return false
  }
  b.x = nx
  b.y = ny
  return axisX
}

/**
 * 模拟「前 preTicks 拍按 preDir（0 = 直接按 wantH），随后一直按 wantH」，返回第几拍起已在净空跑道上横向推进；
 * 不可行返回 -1。
 */
function evalPlan(
  world: World,
  allTanks: readonly Tank[],
  player: Tank,
  lastTurnMs: number,
  wantH: Direction,
  preDir: Direction,
  preTicks: number,
  goalX: number,
  canBoat: boolean,
  speed: number,
): number {
  _work.x = player.x
  _work.y = player.y
  _work.vx = player.vx
  _work.vy = player.vy
  _work.w = player.w
  _work.h = player.h
  _work.dir = player.dir
  _work.prevMoveDir = player.prevMoveDir ?? player.dir
  _work.lastTurnMs = lastTurnMs
  const nowBase = world.frame * TICK_MS
  for (let t = 0; t < MAX_SIM_TICKS; t++) {
    const cmd = t < preTicks ? preDir : wantH
    const xBefore = _work.x
    const axisX = advanceBody(
      world,
      allTanks,
      player.id,
      _work,
      cmd,
      speed,
      canBoat,
      nowBase + t * TICK_MS,
    )
    if (!axisX || t < preTicks) continue
    const movedX = _work.x - xBefore
    const along = wantH === 'left' ? movedX < -0.05 : movedX > 0.05
    if (!along) continue
    const dGoal = wantH === 'left' ? _work.x - goalX : goalX - _work.x
    if (dGoal < 0) {
      // 已越过/到达目标列：只要换轴那一刻脚下跑道能走通本拍即可交回 A*。
      if (runwayClear(world, allTanks, player, _work.x, _work.y, wantH, 4, canBoat)) return t
      continue
    }
    const needPx = Math.min(MAX_RUNWAY_PX, Math.max(MIN_RUNWAY_PX, dGoal))
    if (!runwayClear(world, allTanks, player, _work.x, _work.y, wantH, needPx, canBoat)) continue
    return t
  }
  return -1
}

/**
 * 冰面横向走廊规划：对给定横向方向 `wantH`（左/右），返回本拍应执行的方向（短暂垂直预对齐步或直接 wantH）；
 * 无可行净空横向跑道方案时返回 null。调用方负责「何时启动 / 锁存到何时释放」。
 */
export function iceCorridorStep(
  world: World,
  player: Tank,
  wantH: Direction,
  goal: { col: number; row: number },
): Direction | null {
  if (wantH !== 'left' && wantH !== 'right') return null
  if (!player.alive || player.spawnTimer > 0) return null
  if (!world.isTankOnIce(player)) return null
  const goalX = goal.col * CELL
  const dGoalNow = wantH === 'left' ? player.x - goalX : goalX - player.x
  if (dGoalNow <= 4) return null

  const allTanks = world.allTanks
  const canBoat = (player.boatTimer ?? 0) > 0
  const speed = Math.max(0.5, player.speed)
  const lastTurnMs = player.lastTurnMs ?? TURN_SENTINEL_MS

  // 1) 快路径：直接连续按 wantH 就能在净空跑道完成换轴 ⇒ 立即提交。
  if (evalPlan(world, allTanks, player, lastTurnMs, wantH, wantH, 0, goalX, canBoat, speed) >= 0) {
    return wantH
  }

  // 2) 预对齐搜索：up / down × s = 1..MAX_PRE_TICKS，取最快换轴且落点跑道净空者；同分偏好更小 s。
  let bestScore = Infinity
  let bestCmd: Direction | null = null
  const dirs: readonly Direction[] = ['up', 'down']
  for (let di = 0; di < 2; di++) {
    const pre = dirs[di]!
    for (let s = 1; s <= MAX_PRE_TICKS; s++) {
      const tEnd = evalPlan(
        world,
        allTanks,
        player,
        lastTurnMs,
        wantH,
        pre,
        s,
        goalX,
        canBoat,
        speed,
      )
      if (tEnd < 0) continue
      const score = tEnd + s * 0.001
      if (score < bestScore) {
        bestScore = score
        bestCmd = pre
      }
    }
  }
  return bestCmd
}
