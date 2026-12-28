/**
 * threat.ts — A* 每格威胁成本（用户 2026-12-10：把受击从「闪避层硬扛」改成「路线绕开」）。
 *
 * 背景：pickup 550 场景里执行器受击 4,928 / 人类 2,992，但 512/550 局零受击、
 * 前 14 局占一半伤害 —— 差距集中在「沿路走进敌人火线」。L0 dodge 只能在被瞄准后
 * 横移一拍，实测既躲不开（g21-t1555 那一拍正是 dodge 自己走进弹道的）又会
 * 强行换向 + 重规划，把路线拉长（g65-t5936 462→132 拍）。
 *
 * 做法：把 `utils/pathfind` 已经支持、但生产者被 M0.5 退休的 `threatCosts`
 * 重新接上（§69 基础设施保留）。两类威胁：
 *   ① **已在飞的敌弹**：沿弹道逐格投影，若「子弹到达拍 ≈ 玩家到达拍」（±窗口），
 *      该格记罚 —— A* 自然绕开「会和子弹同时到」的格子；
 *   ② **敌方炮口射线**（还没开的枪）：沿敌人当前朝向投影，按距离衰减记小罚 ——
 *      路线尽量别贴着别人的枪口走。
 *
 * 纯函数、无 RNG、每拍一次 O(弹数×格 + 敌数×格)，只在重规划时算。
 */
import {
  BULLET,
  CELL,
  GRID,
  ICE_ACCEL_TRACTION,
  ICE_DECEL_TRACTION,
  TICK_MS,
  type Direction,
} from '../../../constants'
import { DIR_DX, DIR_DY, DIR_VECTORS, dirIdx } from '../../../utils/direction'
import { snap } from '../../../utils/helpers'
import type { Cell } from '../../../utils/grid-search'
import type { Tank } from '../../../types'
import { LANE_BULLET_TICKS, LANE_CROSS_TICKS } from '../contracts/tuning'
import type { World } from '../../../game/World'
import { laneAhead } from '../core/seal'
import { isBaseBoundBullet } from '../core/base-intercept'
import {
  nextShotSpeed,
  predictHitTickAt,
  shotSpawnAtX,
  shotSpawnAtY,
  shotSpawnXAtDir,
  shotSpawnYAtDir,
} from '../core/shot-model'
import { baseInLine } from '../core/grid'
import { OPPOSITE } from '../contracts/tuning'

/** 已飞敌弹的时间对齐窗口（拍）—— A* 每格成本用。 */
export const THREAT_WINDOW_TICKS = 8
/**
 * 「这一步要不要迈出去」的动态门窗口（拍）：比 A* 那个更紧，因为这里是**换一步走**，
 * 太松会把大量「擦身而过」的弹也当成拦路虎 ⇒ 频繁偏离、烧完成率。
 */
export const THREAT_STEP_WINDOW_TICKS = 5
/** 已飞敌弹的格罚（A* 步代价单位：空地=1）。 */
export const THREAT_BULLET_PENALTY = 3
/** 弹道投影长度（格）。 */
export const THREAT_BULLET_MAX_CELLS = 24

/**
 * 炮弹方向/速度的安全切入检查（2026-12-18，g35 录像）：
 *   · 已在飞的敌弹按 `b.dir` / `b.speed` 逐拍推进，看它是否会撞上玩家
 *     （沿 `dir` 迈一步、或到位后停留）；
 *   · 敌车下一发按 `e.dir` / `e.bulletSpeed` + 冷却剩余拍模拟，命中同样算危险。
 * 只读 World、零分配（AGENTS §14.1），只在决策/迈步前调用。
 */
function terrainBlocksBullet(world: World, bx: number, by: number): boolean {
  if (bx < 0 || by < 0 || bx >= GRID * CELL || by >= GRID * CELL) return true
  const c = (bx / CELL) | 0
  const r = (by / CELL) | 0
  const t = world.tileMap.grid[r]![c]!
  return t === 'brick' || t === 'steel' || t === 'base'
}

/** 子弹（左上角 bx,by，边 BULLET）是否与坦克盒重叠。 */
function bulletOverlapsTank(
  bx: number,
  by: number,
  px: number,
  py: number,
  pw: number,
  ph: number,
): boolean {
  return bx < px + pw && bx + BULLET > px && by < py + ph && by + BULLET > py
}

/**
 * 冰面轨迹预测 scratch（AGENTS §14.1 热路径不分配）：按引擎 `SimulationCombat` 的
 * 速度积分（加速 0.35 / 减速 0.05）、轴锁、垂直轴 snap、地形阻挡逐拍外推玩家位置。
 * 纯预测缓冲、不承载玩法状态；调用完立即消费，不跨拍保存。
 */
const TRACK_MAX = 256
const TRACK_X = new Float64Array(TRACK_MAX)
const TRACK_Y = new Float64Array(TRACK_MAX)

function fillIceTrack(
  world: World,
  player: Tank,
  wantDir: Direction | null,
  horizon: number,
): void {
  let x = player.x
  let y = player.y
  let vx = player.vx
  let vy = player.vy
  const speed = player.speed > 0.1 ? player.speed : 1
  let wantX = 0
  let wantY = 0
  if (wantDir !== null) {
    const wi = dirIdx(wantDir)
    wantX = DIR_DX[wi]! * speed
    wantY = DIR_DY[wi]! * speed
  }
  const canWater = !!(player.boatTimer && player.boatTimer > 0)
  const field = GRID * CELL
  TRACK_X[0] = x
  TRACK_Y[0] = y
  for (let t = 1; t <= horizon; t++) {
    const ic = Math.floor((x + player.w / 2) / CELL)
    const ir = Math.floor((y + player.h / 2) / CELL)
    const onIce =
      ic >= 0 && ir >= 0 && ic < GRID && ir < GRID && world.tileMap.grid[ir]![ic] === 'ice'
    if (onIce) {
      const tx = wantX === 0 ? ICE_DECEL_TRACTION : ICE_ACCEL_TRACTION
      const ty = wantY === 0 ? ICE_DECEL_TRACTION : ICE_ACCEL_TRACTION
      vx += (wantX - vx) * tx
      vy += (wantY - vy) * ty
      if (wantX === 0 && Math.abs(vx) < 0.02) vx = 0
      if (wantY === 0 && Math.abs(vy) < 0.02) vy = 0
    } else {
      vx = wantX
      vy = wantY
    }
    const axisX = Math.abs(vx) >= Math.abs(vy)
    if (axisX) vy = 0
    else vx = 0
    if (vx !== 0 || vy !== 0) {
      if (axisX) y = snap(y, CELL)
      else x = snap(x, CELL)
      const nx = x + vx
      const ny = y + vy
      if (nx < 0 || ny < 0 || nx + player.w > field || ny + player.h > field) {
        if (axisX) {
          x = vx < 0 ? 0 : field - player.w
          vx = 0
        } else {
          y = vy < 0 ? 0 : field - player.h
          vy = 0
        }
      } else if (world.rectHitsTerrain(nx, ny, player.w, player.h, canWater)) {
        if (axisX) {
          x = snap(x, CELL)
          vx = 0
        } else {
          y = snap(y, CELL)
          vy = 0
        }
      } else {
        x = nx
        y = ny
      }
    }
    TRACK_X[t] = x
    TRACK_Y[t] = y
  }
}

/** 普通地面单步轨迹：沿 dir 线性最多一格；垂直轴按引擎 `SimulationCombat.updateMovement`
 * 同口径 snap 到 16 倍数（转向时从半格位置被拉进相邻弹带，旧线性外推会漏判）。 */
function fillLinearTrack(player: Tank, dir: Direction, horizon: number, snapPerp: boolean): void {
  const di = dirIdx(dir)
  const dx = DIR_DX[di]!
  const dy = DIR_DY[di]!
  const speed = player.speed > 0.1 ? player.speed : 1
  const x0 = snapPerp && dx === 0 ? snap(player.x, CELL) : player.x
  const y0 = snapPerp && dy === 0 ? snap(player.y, CELL) : player.y
  TRACK_X[0] = player.x
  TRACK_Y[0] = player.y
  for (let t = 1; t <= horizon; t++) {
    const moved = Math.min(CELL, t * speed)
    TRACK_X[t] = x0 + dx * moved
    TRACK_Y[t] = y0 + dy * moved
  }
}

/** 沿给定轨迹与敌方子弹（已有 + 敌车下一发）判定 [fromTick,toTick] 内是否会被命中。 */
function simulatedHit(
  world: World,
  player: Tank,
  startX: number,
  startY: number,
  moveDx: number,
  moveDy: number,
  maxMovePx: number,
  fromTick: number,
  toTick: number,
  horizon: number,
  bulletCountBefore: number,
  includeNextShot = true,
  iceTrack = false,
  iceDir: Direction | null = null,
  snapPerp = false,
): boolean {
  const speed = player.speed > 0.1 ? player.speed : 1
  const trackHorizon = Math.min(horizon, TRACK_MAX - 1)
  if (iceTrack) fillIceTrack(world, player, iceDir, trackHorizon)
  // ① 已经在飞的敌方子弹：按各自方向/速度推进。
  const bullets = world.bullets
  for (let i = 0; i < bulletCountBefore; i++) {
    const b = bullets[i]!
    if (!b.alive || b.isPlayer || b.allegiance !== 'enemy') continue
    // 用户口径（2026-12-19）：直击基地的敌弹不躲闪/不提前规避（由 base-intercept 接管）。
    if (isBaseBoundBullet(world, b)) continue
    const bdi = dirIdx(b.dir)
    const bdx = DIR_DX[bdi]!
    const bdy = DIR_DY[bdi]!
    const bs = b.speed > 0.1 ? b.speed : 1
    let bx = b.x
    let by = b.y
    for (let t = 1; t <= horizon; t++) {
      if (t > toTick) break
      bx += bdx * bs
      by += bdy * bs
      if (bx < 0 || by < 0 || bx >= GRID * CELL || by >= GRID * CELL) break
      const tc = (bx / CELL) | 0
      const tr = (by / CELL) | 0
      const tt = world.tileMap.grid[tr]![tc]!
      if (tt === 'brick' || tt === 'steel' || tt === 'base') break
      if (t < fromTick || t > toTick) continue
      let px: number
      let py: number
      if (iceTrack) {
        const ti = t <= trackHorizon ? t : trackHorizon
        px = TRACK_X[ti]!
        py = TRACK_Y[ti]!
      } else {
        const moved = Math.min(maxMovePx, t * speed)
        // 实际引擎在移动轴上先 snap 垂直轴（`SimulationCombat.updateMovement`）：
        // 转向/移动的落点可能横移 ≤8px 进入已有敌弹路径，不能按旧坐标线性外推。
        px = startX + moveDx * moved
        py = startY + moveDy * moved
        if (snapPerp) {
          if (moveDx !== 0 && moveDy === 0) py = Math.round(startY / CELL) * CELL
          else if (moveDy !== 0 && moveDx === 0) px = Math.round(startX / CELL) * CELL
        }
      }
      if (bulletOverlapsTank(bx, by, px, py, player.w, player.h)) return true
    }
  }
  // ② 敌车下一发（冰冻 / EMP 期间不能开火）。
  if (!includeNextShot || world.freezeTimer > 0 || world.empTimer > 0) return false
  const tanks = world.tanks
  for (let i = 0; i < tanks.length; i++) {
    const e = tanks[i]!
    if (!e.alive || e.allegiance !== 'enemy' || e.spawnTimer > 0) continue
    // 炮口直指基地（弹道裸奔）⇒ 这发是给基地的，不提前规避。
    if (laneAhead(world, e) === 'base') continue
    const cd = fireReadyInTicks(world, e)
    if (cd > toTick || cd > horizon - 1) continue
    const edi = dirIdx(e.dir)
    const edx = DIR_DX[edi]!
    const edy = DIR_DY[edi]!
    const bs = e.bulletSpeed > 0.1 ? e.bulletSpeed : 4
    // 与引擎 tryFire 同口径：真实炮口出生点（左上角）。
    let bx = shotSpawnAtX(e.x, e.w, e.dir)
    let by = shotSpawnAtY(e.y, e.h, e.dir)
    for (let t = cd; t <= horizon; t++) {
      if (t > toTick) break
      if (t > cd) {
        bx += edx * bs
        by += edy * bs
      }
      if (bx < 0 || by < 0 || bx >= GRID * CELL || by >= GRID * CELL) break
      const tc = (bx / CELL) | 0
      const tr = (by / CELL) | 0
      const tt = world.tileMap.grid[tr]![tc]!
      if (tt === 'brick' || tt === 'steel' || tt === 'base') break
      if (t < fromTick || t > toTick) continue
      let px: number
      let py: number
      if (iceTrack) {
        const ti = t <= trackHorizon ? Math.max(0, t) : trackHorizon
        px = TRACK_X[ti]!
        py = TRACK_Y[ti]!
      } else {
        const moved = Math.min(maxMovePx, Math.max(0, t) * speed)
        px = startX + moveDx * moved
        py = startY + moveDy * moved
      }
      if (bulletOverlapsTank(bx, by, px, py, player.w, player.h)) return true
    }
  }
  return false
}

/**
 * 这一步会不会被击中：玩家沿 `dir` 迈出一步（最多一格）时，按地图上敌方子弹的
 * 方向与速度、以及敌车下一发（同向/同速）判断是否会被命中。
 */
export function stepWouldBeHit(world: World, player: Tank, dir: Direction, horizon = 28): boolean {
  const v = DIR_VECTORS[dir]
  const bulletCount = world.bullets.length
  const ice = world.isTankOnIce(player)
  return simulatedHit(
    world,
    player,
    player.x,
    player.y,
    v.dx,
    v.dy,
    CELL,
    1,
    horizon,
    horizon,
    bulletCount,
    true,
    ice,
    ice ? dir : null,
  )
}

/** 玩家 2×2 位置在垂直于敌车炮口轴的方向上与敌车对齐（2px 内，可对枪对消）。 */
export function laneAlignedAt(e: Tank, x: number, y: number): boolean {
  const v = DIR_VECTORS[e.dir]
  return v.dx === 0 ? Math.abs(x - e.x) <= 2 : Math.abs(y - e.y) <= 2
}

/**
 * 沿 `dir` 迈一步（冰面按真实惯性轨迹外推）时，是否会进入/停留在某辆敌车
 * **当前炮口射线**（未开的枪）内。用于清场非 DEFEND 安全切场：即使敌车正在装填
 * 冷却，也不把车身滑进它的前进火线。已在火线里时返回 false（允许脱离）。
 *
 * `duelTarget`（自由 HUNT tracking southStrikeThreat 的修正口径，2026-12-28）：
 * 目标火力弱于玩家且本步安全切入时允许进入目标火线，但必须满足对齐弹道以对枪：
 *   · 垂直于目标弹道轴切入 ⇒ 出步方向必须是朝目标弹道对齐的方向（`laneAlignDir`）；
 *   · 沿目标弹道轴切入 ⇒ 引擎 snap 后的落位必须已与目标弹道对齐（不错开半格换血）。
 * 其它敌车火线仍照常拦截。
 */
export function stepEntersEnemyFireLane(
  world: World,
  player: Tank,
  dir: Direction,
  horizon = 28,
  duelTarget: Tank | null = null,
  snapPerp = false,
): boolean {
  if (!player.alive) return false
  if (laneCoverCountOnBox(world, player.x, player.y, player.w, player.h) > 0) return false
  const h = Math.min(horizon, TRACK_MAX - 1)
  if (world.isTankOnIce(player)) fillIceTrack(world, player, dir, h)
  else fillLinearTrack(player, dir, h, snapPerp)
  const tanks = world.allTanks
  for (let i = 0; i < tanks.length; i++) {
    const e = tanks[i]!
    if (!e.alive || e.allegiance !== 'enemy' || e.spawnTimer > 0) continue
    if (laneAhead(world, e) === 'base') continue
    // 已在该车火线内 ⇒ 允许离开/继续脱离它；但不得切入另一辆车的火线。
    if (enemyLaneCoversBox(world, e, player.x, player.y, player.w, player.h)) continue
    if (duelTarget !== null && e.id === duelTarget.id) {
      let enterT = -1
      for (let t = 1; t <= h; t++) {
        if (enemyLaneCoversBox(world, e, TRACK_X[t]!, TRACK_Y[t]!, player.w, player.h)) {
          enterT = t
          break
        }
      }
      if (enterT < 0) continue
      const v = DIR_VECTORS[e.dir]
      const perpendicularMove =
        (v.dx === 0 && (dir === 'left' || dir === 'right')) ||
        (v.dy === 0 && (dir === 'up' || dir === 'down'))
      if (perpendicularMove) {
        const align = laneAlignDir(player, e)
        if (align === null || align !== dir) return true
      } else if (!laneAlignedAt(e, TRACK_X[enterT]!, TRACK_Y[enterT]!)) {
        return true
      }
      continue
    }
    for (let t = 1; t <= h; t++) {
      if (enemyLaneCoversBox(world, e, TRACK_X[t]!, TRACK_Y[t]!, player.w, player.h)) return true
    }
  }
  return false
}

/**
 * 这一步会不会被**地图上已有的敌方炮弹**击中（不看敌车下一发）。
 * 规则 2：移动前先算已在飞的弹；会中就别迈这一步（帮基地挡弹的例外由调用方处理）。
 */
export function existingBulletWouldHitStep(
  world: World,
  player: Tank,
  dir: Direction,
  horizon = 28,
): boolean {
  const v = DIR_VECTORS[dir]
  const bulletCount = world.bullets.length
  const ice = world.isTankOnIce(player)
  return simulatedHit(
    world,
    player,
    player.x,
    player.y,
    v.dx,
    v.dy,
    CELL,
    1,
    horizon,
    horizon,
    bulletCount,
    false,
    ice,
    ice ? dir : null,
    true,
  )
}

/** 原地不动是否也会被地图上已有的敌方炮弹击中（用于规则 2：原地也中弹时不禁止移动）。 */
export function existingBulletWouldHitStay(world: World, player: Tank, horizon = 28): boolean {
  const bulletCount = world.bullets.length
  const ice = world.isTankOnIce(player)
  return simulatedHit(
    world,
    player,
    player.x,
    player.y,
    0,
    0,
    0,
    1,
    horizon,
    horizon,
    bulletCount,
    false,
    ice,
    null,
  )
}

/**
 * 玩家在 `arriveTicks` 拍后到位并停留 `dwellTicks` 拍时，是否会在这段时间内被
 * 敌方子弹（已有 + 敌车下一发）命中。用于站位候选的安全过滤。
 */
export function cellWouldBeHit(
  world: World,
  player: Tank,
  col: number,
  row: number,
  arriveTicks: number,
  dwellTicks = 12,
): boolean {
  const from = Math.max(1, Math.round(arriveTicks))
  const to = from + Math.max(1, dwellTicks)
  const bulletCount = world.bullets.length
  return simulatedHit(world, player, col * CELL, row * CELL, 0, 0, 0, from, to, to, bulletCount)
}

/**
 * 敌方射线（未开的枪）的格罚上限。
 *
 * **2026-12-11 强度扫描后缺省 0（关）**：修掉 `chooseAim` 的尺寸 bug 后这个旋钮第一次真正
 * 生效，550 pickup 片段上 0/1.2/3/6 的读数：受击 2,306 / 2,350 / 2,350 / 2,350，命中
 * 255 / 251 / 251 / 248 ⇒ 大于 1.2 完全无收益，而 1.2 本身比 0 **多 44 伤害 / 少 4 命中**
 * （与「沿途开火」选路叠加时互相抵消）。收路线的收益来自 `fire-route`，不是火线罚。
 * 保留旋钮供其它语料/关卡复用；`--lane-penalty N` 可重新打开。
 */
export const THREAT_LANE_PENALTY = 0
export const THREAT_LANE_FALLOFF = 0.12
/** 敌方射线投影长度（格）。 */
export const THREAT_LANE_MAX_CELLS = 14
/**
 * 「这一步要不要迈出去」动态门：目的地格与敌弹时间对齐就停一拍；
 * 连续停超过这个拍数就强制走（避免被一发给钉死）。
 */
export const THREAT_STEP_MAX_HOLDS = 16
/** 动态门认的「敌射线」距离上限（格）：再远就算被照也不值得停步。 */
export const THREAT_STEP_LANE_CELLS = 8

// ---- 2026-12-11 横扫脱离弹道（`evadeDir` / `huntEvade`）----
/**
 * 安全横向净空（px，玩家中心到弹道中线）：坦克半宽 16 + 弹半宽 2 + 余量。
 * 低于它就会被擦着打中（实测命中弹的轴线偏移正好落在 0–19px）。
 * 剂量（hunt1 1,143 段配对，damage / 完成）：20 = 39,636 / 93.9% · 26 = 38,118 / 93.6% ·
 * **32 = 35,486 / 93.4%** · 40 = 36,570 / 93.1% · 48 = 35,988 / 92.8%（基线 41,916 / 94.3%）。
 * 32 之后饱和，取 32（= 一个车身宽，物理上真正出弹道）。
 */
export const EVADE_CLEARANCE_PX = 32
/** 至少还剩这么多拍才值得横移（更近就来不及；玩家 ~1.7px/拍）。 */
export const EVADE_MIN_TICKS = 8
/** 只理会这么远以内的来袭弹（格）——更远的先撞墙/自己会散。 */
export const EVADE_MAX_CELLS = 12
/**
 * 枪口预判（`readyMuzzleDir`）的距离上限（格）：再远的枪口，敌人开火后我方还有足够时间反应；
 * 近处（≤8 格）开火后 15–30 拍就到，等子弹出来再挪已经晚了。
 */
export const EVADE_MUZZLE_CELLS = 8
/** 枪口预判只对「还剩这么多拍就能开火」的敌车触发（缺省 6 ≈ 半个冷却窗口）。 */
export const EVADE_MUZZLE_READY_TICKS = 6
/** 枪口预判的复躲冷却（拍）：刚横移过就不再连续触发，防止与路径来回拉扯。 */
export const EVADE_MUZZLE_CD = 12

/**
 * 计算本拍 A* 每格威胁成本（`row*GRID+col`，与 `pathfind` 内部 cellKey 同约定）。
 * 返回全新数组；调用方（controller）按拍缓存。
 */
export function buildThreatCosts(
  world: World,
  fromCell: Cell,
  /** 敌方炮口射线的格罚上限（缺省 `THREAT_LANE_PENALTY`；A/B 扫描用）。 */
  lanePenalty = THREAT_LANE_PENALTY,
  /** 敌方炮口射线投影长度（格）。 */
  laneCells = THREAT_LANE_MAX_CELLS,
  /**
   * 定时定价（缺省关）：只罚「我到达时它正好在开枪窗口里」的火线格 —— 敌人刚开过枪
   * （cd 大）时火线格免费，A* 自然把跨线排进安全窗口，而不是到路口才判断。
   */
  laneTiming = false,
  /** 被控制坦克（缺省 `world.player`；P2/守卫各自指向自己）。 */
  player?: Tank | null,
  /** 可选复用缓冲（Navigation 跨帧复用；传入时先清零）。 */
  out?: Float64Array,
): Float64Array {
  const buf = out ?? new Float64Array(GRID * GRID)
  if (out) buf.fill(0)
  const p = player !== undefined ? player : world.player
  if (!p || !p.alive) return buf
  const ps = p.speed > 0.1 ? p.speed : 1

  // ① 已在飞的敌弹
  const bullets = world.bullets
  for (let i = 0; i < bullets.length; i++) {
    const b = bullets[i]!
    if (!b.alive || b.isPlayer) continue
    if (b.allegiance !== 'enemy') continue
    if (isBaseBoundBullet(world, b)) continue
    const v = DIR_VECTORS[b.dir]
    const speed = b.speed > 0.1 ? b.speed : 1
    const bcx = b.x + b.w / 2
    const bcy = b.y + b.h / 2
    for (let d = 0; d <= THREAT_BULLET_MAX_CELLS * CELL; d += CELL) {
      const fx = bcx + v.dx * d
      const fy = bcy + v.dy * d
      if (fx < 0 || fx >= GRID * CELL || fy < 0 || fy >= GRID * CELL) break
      const col = Math.floor(fx / CELL)
      const row = Math.floor(fy / CELL)
      const terrain = world.tileMap.grid[row]![col]!
      if (terrain === 'brick' || terrain === 'steel') break
      // 子弹到达该格还要 d/speed 拍；玩家从 fromCell 过去要 manhattan 格 ÷ 速度。
      const bulletTick = d / speed
      const playerTick = ((Math.abs(col - fromCell.col) + Math.abs(row - fromCell.row)) * CELL) / ps
      if (
        bulletTick >= playerTick - THREAT_WINDOW_TICKS &&
        bulletTick <= playerTick + THREAT_WINDOW_TICKS
      ) {
        const idx = row * GRID + col
        if (buf[idx]! < THREAT_BULLET_PENALTY) buf[idx] = THREAT_BULLET_PENALTY
      }
    }
  }

  // ② 敌方炮口射线（未开的枪）—— `lanePenalty <= 0` 时整段跳过（缺省关）。
  if (!(lanePenalty > 0)) return buf
  const tanks = world.allTanks
  for (let i = 0; i < tanks.length; i++) {
    const e = tanks[i]!
    if (!e.alive || e.allegiance !== 'enemy' || e.spawnTimer > 0) continue
    if (laneAhead(world, e) === 'base') continue
    const v = DIR_VECTORS[e.dir]
    const m = muzzleOfTank(e)
    for (let step = 1; step <= laneCells; step++) {
      const fx = m.x + v.dx * step * CELL
      const fy = m.y + v.dy * step * CELL
      if (fx < 0 || fx >= GRID * CELL || fy < 0 || fy >= GRID * CELL) break
      const col = Math.floor(fx / CELL)
      const row = Math.floor(fy / CELL)
      const terrain = world.tileMap.grid[row]![col]!
      if (terrain === 'brick' || terrain === 'steel' || terrain === 'base') break
      const idx = row * GRID + col
      let cost = lanePenalty * Math.max(0, 1 - step * THREAT_LANE_FALLOFF)
      if (laneTiming && cost > 0) {
        // 我到达这一格 ≈ manhattan 格数 × 格宽 / 速度；跨过火线还要 ~2 格，
        // 子弹在火线里再飞 ~12 拍。敌人的开枪拍落进这个区间 ⇒ 危险，否则免费。
        const arrive = ((Math.abs(col - fromCell.col) + Math.abs(row - fromCell.row)) * CELL) / ps
        const iv = e.nextFireInterval ?? 0
        const since = world.frame * TICK_MS - (e.lastFire ?? -9999)
        const cd = iv > 0 ? Math.max(0, Math.ceil((iv - since) / TICK_MS)) : 0
        if (cd > arrive + LANE_CROSS_TICKS + LANE_BULLET_TICKS) cost = 0
      }
      if (cost > buf[idx]!) buf[idx] = cost
    }
  }

  return buf
}

/**
 * 单格威胁（每拍用，只看**已在飞的敌弹**）：子弹到达 `cell` 的拍数 ≈ 玩家从 `fromCell`
 * 过去的拍数（±窗口）时给 `THREAT_BULLET_PENALTY`。比 `buildThreatCosts` 便宜得多
 * （只算一格），供「这一步要不要迈出去」的动态门使用。
 */
export function threatAt(
  world: World,
  cell: Cell,
  fromCell: Cell,
  windowTicks = THREAT_STEP_WINDOW_TICKS,
  /** 被控制坦克（缺省 `world.player`；P2/守卫各自指向自己）。 */
  player?: Tank | null,
): number {
  const p = player !== undefined ? player : world.player
  if (!p || !p.alive) return 0
  const ps = p.speed > 0.1 ? p.speed : 1
  // 坦克是 2×2 足迹：子弹只要穿过**落点足迹**的任一格都算「会落在前进位置」。
  // 零分配内联（旧实现每调用分配 foot 数组 + 闭包）：
  const cLo = cell.col
  const cHi = cell.col + 1 < GRID ? cell.col + 1 : cell.col
  const rLo = cell.row
  const rHi = cell.row + 1 < GRID ? cell.row + 1 : cell.row
  const fc = fromCell.col
  const fr = fromCell.row
  const grid = world.tileMap.grid
  const bullets = world.bullets
  for (let i = 0; i < bullets.length; i++) {
    const b = bullets[i]!
    if (!b.alive || b.isPlayer || b.allegiance !== 'enemy') continue
    if (isBaseBoundBullet(world, b)) continue
    const bdi = dirIdx(b.dir)
    const bdx = DIR_DX[bdi]!
    const bdy = DIR_DY[bdi]!
    const speed = b.speed > 0.1 ? b.speed : 1
    const bcx = b.x + b.w / 2
    const bcy = b.y + b.h / 2
    for (let d = 0; d <= THREAT_BULLET_MAX_CELLS * CELL; d += CELL) {
      const fx = bcx + bdx * d
      const fy = bcy + bdy * d
      if (fx < 0 || fx >= GRID * CELL || fy < 0 || fy >= GRID * CELL) break
      const col = Math.floor(fx / CELL)
      const row = Math.floor(fy / CELL)
      const terrain = grid[row]![col]!
      if (terrain === 'brick' || terrain === 'steel') break
      if (col < cLo || col > cHi || row < rLo || row > rHi) continue
      const bulletTick = d / speed
      const playerTick = ((Math.abs(col - fc) + Math.abs(row - fr)) * CELL) / ps
      if (bulletTick >= playerTick - windowTicks && bulletTick <= playerTick + windowTicks) {
        return THREAT_BULLET_PENALTY
      }
    }
  }
  return 0
}

/**
 * 两格中心之间是否被砖/钢/基地挡住（Bresenham，端点不计）。
 * 只用于「敌人看不看得见我」：地形是唯一遮挡物（坦克不挡视线）。
 */
function lineBlocked(world: World, a: Cell, b: Cell): boolean {
  let x0 = a.col
  let y0 = a.row
  const x1 = b.col
  const y1 = b.row
  const dx = Math.abs(x1 - x0)
  const dy = Math.abs(y1 - y0)
  const sx = x0 < x1 ? 1 : -1
  const sy = y0 < y1 ? 1 : -1
  let err = dx - dy
  for (;;) {
    if (x0 === x1 && y0 === y1) return false
    const e2 = 2 * err
    if (e2 > -dy) {
      err -= dy
      x0 += sx
    }
    if (e2 < dx) {
      err += dx
      y0 += sy
    }
    if (x0 === x1 && y0 === y1) return false
    const t = world.tileMap.get(x0, y0)
    if (t === 'brick' || t === 'steel' || t === 'base') return true
  }
}

/**
 * 敌车 `e` 是否看得见玩家（中心到中心无地形遮挡）。
 * 用于「等窗口」：看得见时停下来等 = 给它 10+ 拍转身瞄准，必须禁止。
 */
export function enemySeesPlayer(world: World, e: Tank, player: Tank): boolean {
  const ec = {
    col: Math.floor((e.x + e.w / 2) / CELL),
    row: Math.floor((e.y + e.h / 2) / CELL),
  }
  const pc = {
    col: Math.floor((player.x + player.w / 2) / CELL),
    row: Math.floor((player.y + player.h / 2) / CELL),
  }
  return !lineBlocked(world, ec, pc)
}

/**
 * 是否**任何**敌车看得见玩家。等窗口只能用这个：只看「挡路那辆」不够 ——
 * 逐拍实测 171 个等待拍全部在**另一辆**车的视线里（`tmp/fire-gap-lw3`）。
 */
export function anyEnemySeesPlayer(world: World, player: Tank): boolean {
  const tanks = world.allTanks
  for (let i = 0; i < tanks.length; i++) {
    const e = tanks[i]!
    if (!e.alive || e.allegiance !== 'enemy' || e.spawnTimer > 0) continue
    if (enemySeesPlayer(world, e, player)) return true
  }
  return false
}

/** 2×2 足迹的四格（越界丢弃；与 `goal/grid.tankCell` 的左上角口径一致）。 */
export function footprintCells(cell: Cell): Cell[] {
  const out: Cell[] = [cell]
  if (cell.col + 1 < GRID) out.push({ col: cell.col + 1, row: cell.row })
  if (cell.row + 1 < GRID) out.push({ col: cell.col, row: cell.row + 1 })
  if (cell.col + 1 < GRID && cell.row + 1 < GRID) out.push({ col: cell.col + 1, row: cell.row + 1 })
  return out
}

/**
 * 敌车 `e` 是否看得见 2×2 足迹 `cell`（任一格中心无砖/钢/基地遮挡）。
 * 用**足迹**而不是中心格：坦克 32×32，子弹擦到任一角都算命中，只查中心会
 * 把「半个车身露在墙角外」误判成掩体后。
 */
export function enemySeesCell(world: World, e: Tank, cell: Cell): boolean {
  const ec = {
    col: Math.floor((e.x + e.w / 2) / CELL),
    row: Math.floor((e.y + e.h / 2) / CELL),
  }
  const cells = footprintCells(cell)
  for (let i = 0; i < cells.length; i++) {
    if (!lineBlocked(world, ec, cells[i]!)) return true
  }
  return false
}

/**
 * 路线层掩体的每格折扣（A* 步代价单位，值域 `[0, 1)`——必须小于 1，否则步代价会 ≤ 0）。
 * 冷却中折扣更重：这时「站在墙后」真的能省下一次挨打，而枪已就绪时站在墙后反而挡自己。
 */
export const COVER_ROUTE_BONUS_COOLING = 0.45
export const COVER_ROUTE_BONUS_READY = 0.2

/**
 * 每格掩体收益（`row*GRID+col`，与 `pathfind` 同约定）：**没有任何敌车看得见**的格记正收益，
 * 冷却中 `COVER_ROUTE_BONUS_COOLING`、枪已就绪 `COVER_ROUTE_BONUS_READY`。
 *
 * 与 `buildThreatCosts` 互补：威胁图是「别撞上已经瞄着我的东西」，掩体图是「提前走到
 * 敌人打不到我的位置」——后者才是人类「慢 + 站在安全处」的选路版本（R13）。
 * 纯函数、无 RNG；每格 O(敌数×LOS)，只在重规划时算一次（controller 按拍缓存）。
 */
export function buildCoverBonus(
  world: World,
  cooling = COVER_ROUTE_BONUS_COOLING,
  ready = COVER_ROUTE_BONUS_READY,
  /** 被控制坦克（缺省 `world.player`；P2/守卫各自指向自己）。 */
  player?: Tank | null,
  /** 可选复用缓冲（Navigation 跨帧复用；传入时先清零）。 */
  out?: Float64Array,
): Float64Array {
  const buf = out ?? new Float64Array(GRID * GRID)
  if (out) buf.fill(0)
  const p = player !== undefined ? player : world.player
  if (!p || !p.alive) return buf
  let enemies = 0
  const tanks = world.allTanks
  for (let i = 0; i < tanks.length; i++) {
    const e = tanks[i]!
    if (e.alive && e.allegiance === 'enemy' && e.spawnTimer <= 0) enemies += 1
  }
  if (enemies === 0) return buf
  const iv = p.nextFireInterval ?? 0
  const since = world.frame * TICK_MS - (p.lastFire ?? -9999)
  const bonus = iv > 0 && since < iv ? cooling : ready
  for (let row = 0; row < GRID; row++) {
    for (let col = 0; col < GRID; col++) {
      if (!anyEnemySeesCell(world, { col, row })) buf[row * GRID + col] = bonus
    }
  }
  return buf
}

/** 是否有**任何**敌车看得见该 2×2 足迹（「停在掩体后」的唯一判据）。 */
export function anyEnemySeesCell(world: World, cell: Cell): boolean {
  const tanks = world.allTanks
  for (let i = 0; i < tanks.length; i++) {
    const e = tanks[i]!
    if (!e.alive || e.allegiance !== 'enemy' || e.spawnTimer > 0) continue
    if (enemySeesCell(world, e, cell)) return true
  }
  return false
}

/**
 * `cell` 是否处在**指定敌人**的当前炮口射线内（未开的枪）。逐格检查直到被墙挡。
 * 单独导出给「进火线前等安全窗口」用：需要知道是哪一辆车、它还有几拍开枪。
 */
export function enemyLaneCovers(
  world: World,
  e: { x: number; y: number; w: number; h: number; dir: 'up' | 'down' | 'left' | 'right' },
  cell: Cell,
  maxCells = THREAT_LANE_MAX_CELLS,
): boolean {
  const v = DIR_VECTORS[e.dir]
  const m = muzzleOfTank(e)
  for (let step = 0; step <= maxCells; step++) {
    const fx = m.x + v.dx * step * CELL
    const fy = m.y + v.dy * step * CELL
    if (fx < 0 || fx >= GRID * CELL || fy < 0 || fy >= GRID * CELL) break
    // 弹丸 6px 矩形常跨格边界：按矩形覆盖的所有格判定（与 `shot-model` 同口径）。
    const c0 = Math.floor((fx - BULLET / 2) / CELL)
    const c1 = Math.floor((fx + BULLET / 2 - 0.001) / CELL)
    const r0 = Math.floor((fy - BULLET / 2) / CELL)
    const r1 = Math.floor((fy + BULLET / 2 - 0.001) / CELL)
    let blocked = false
    let hit = false
    for (let rr = r0; rr <= r1; rr++) {
      for (let cc = c0; cc <= c1; cc++) {
        if (rr < 0 || rr >= GRID || cc < 0 || cc >= GRID) return false
        const terrain = world.tileMap.get(cc, rr)
        if (terrain === 'brick' || terrain === 'steel' || terrain === 'base') blocked = true
        if (cc === cell.col && rr === cell.row) hit = true
      }
    }
    if (blocked) break
    if (hit) return true
  }
  return false
}

/**
 * 敌车 `e` 的当前炮口射线（未开的枪）是否覆盖像素矩形 (x,y,w,h)。
 * 按真实 6px 弹丸矩形逐格推进 + 地形阻挡，与引擎弹道同口径；修正单格
 * `enemyLaneCovers` 漏判「半个车身压在弹道上」（g24 1:00：中心格不在线、左边缘被击毙）。
 */
const ELB_CACHE_SIZE = 256
interface EnemyLaneBoxEntry {
  e: object | null
  ex: number
  ey: number
  ew: number
  eh: number
  edir: string
  x: number
  y: number
  w: number
  h: number
  maxCells: number
  tm: World['tileMap'] | null
  rev: number
  res: boolean
}
const _elbCache: EnemyLaneBoxEntry[] = Array.from({ length: ELB_CACHE_SIZE }, () => ({
  e: null,
  ex: NaN,
  ey: NaN,
  ew: NaN,
  eh: NaN,
  edir: '',
  x: NaN,
  y: NaN,
  w: NaN,
  h: NaN,
  maxCells: -1,
  tm: null,
  rev: -1,
  res: false,
}))

export function enemyLaneCoversBox(
  world: World,
  e: { x: number; y: number; w: number; h: number; dir: 'up' | 'down' | 'left' | 'right' },
  x: number,
  y: number,
  w: number,
  h: number,
  maxCells = THREAT_LANE_MAX_CELLS,
): boolean {
  const tm = world.tileMap
  const eid = (e as { id?: number }).id
  const idx =
    ((eid !== undefined ? eid * 17 : (e.x | 0) * 7 + (e.y | 0)) +
      ((x / CELL) | 0) * 31 +
      ((y / CELL) | 0) * 13 +
      maxCells) &
    (ELB_CACHE_SIZE - 1)
  const slot = _elbCache[idx]!
  if (
    slot.e === e &&
    slot.ex === e.x &&
    slot.ey === e.y &&
    slot.ew === e.w &&
    slot.eh === e.h &&
    slot.edir === e.dir &&
    slot.x === x &&
    slot.y === y &&
    slot.w === w &&
    slot.h === h &&
    slot.maxCells === maxCells &&
    slot.tm === tm &&
    slot.rev === tm.revision
  ) {
    return slot.res
  }
  const res = computeEnemyLaneCoversBox(world, e, x, y, w, h, maxCells)
  slot.e = e
  slot.ex = e.x
  slot.ey = e.y
  slot.ew = e.w
  slot.eh = e.h
  slot.edir = e.dir
  slot.x = x
  slot.y = y
  slot.w = w
  slot.h = h
  slot.maxCells = maxCells
  slot.tm = tm
  slot.rev = tm.revision
  slot.res = res
  return res
}

const ELR_CACHE_SIZE = 128
const _elrE: Array<object | null> = Array.from({ length: ELR_CACHE_SIZE }, () => null)
const _elrX = new Float64Array(ELR_CACHE_SIZE)
const _elrY = new Float64Array(ELR_CACHE_SIZE)
const _elrW = new Float64Array(ELR_CACHE_SIZE)
const _elrH = new Float64Array(ELR_CACHE_SIZE)
const _elrDir: string[] = Array.from({ length: ELR_CACHE_SIZE }, () => '')
const _elrTm: Array<World['tileMap'] | null> = Array.from({ length: ELR_CACHE_SIZE }, () => null)
const _elrRev = new Int32Array(ELR_CACHE_SIZE)
const _elrMax = new Int16Array(ELR_CACHE_SIZE)
const _elrRes = new Int16Array(ELR_CACHE_SIZE)

/**
 * 炮口射线未被地形挡住的最大步数（≤ maxCells；-1 = 第 0 步即越界/被挡）。
 * 同一敌车在多个候选 box 查询间复用（地形扫描与相 box 无关）。
 */
function enemyLaneReach(
  world: World,
  e: { x: number; y: number; w: number; h: number; dir: 'up' | 'down' | 'left' | 'right' },
  maxCells: number,
): number {
  const tm = world.tileMap
  const eid = (e as { id?: number }).id
  const i = ((eid !== undefined ? eid * 29 : 7) + maxCells) & (ELR_CACHE_SIZE - 1)
  if (
    _elrE[i] === e &&
    _elrX[i] === e.x &&
    _elrY[i] === e.y &&
    _elrW[i] === e.w &&
    _elrH[i] === e.h &&
    _elrDir[i] === e.dir &&
    _elrTm[i] === tm &&
    _elrRev[i] === tm.revision &&
    _elrMax[i] === maxCells
  ) {
    return _elrRes[i]!
  }
  const di = dirIdx(e.dir)
  const dx = DIR_DX[di]!
  const dy = DIR_DY[di]!
  const mx = shotSpawnXAtDir(e.x, e.w, dx) + BULLET / 2
  const my = shotSpawnYAtDir(e.y, e.h, dy) + BULLET / 2
  const grid = tm.grid
  let res = -1
  for (let step = 0; step <= maxCells; step++) {
    const bx = mx + dx * step * CELL - BULLET / 2
    const by = my + dy * step * CELL - BULLET / 2
    if (bx < -BULLET || by < -BULLET || bx >= GRID * CELL || by >= GRID * CELL) break
    const c0 = Math.floor(bx / CELL)
    const c1 = Math.floor((bx + BULLET - 0.001) / CELL)
    const r0 = Math.floor(by / CELL)
    const r1 = Math.floor((by + BULLET - 0.001) / CELL)
    let blocked = false
    for (let rr = r0; rr <= r1; rr++) {
      if (rr < 0 || rr >= GRID) {
        blocked = true
        break
      }
      const grow = grid[rr]!
      for (let cc = c0; cc <= c1; cc++) {
        if (cc < 0 || cc >= GRID) {
          blocked = true
          break
        }
        const terrain = grow[cc]!
        if (terrain === 'brick' || terrain === 'steel' || terrain === 'base') {
          blocked = true
          break
        }
      }
      if (blocked) break
    }
    if (blocked) break
    res = step
  }
  _elrE[i] = e
  _elrX[i] = e.x
  _elrY[i] = e.y
  _elrW[i] = e.w
  _elrH[i] = e.h
  _elrDir[i] = e.dir
  _elrTm[i] = tm
  _elrRev[i] = tm.revision
  _elrMax[i] = maxCells
  _elrRes[i] = res
  return res
}

function computeEnemyLaneCoversBox(
  world: World,
  e: { x: number; y: number; w: number; h: number; dir: 'up' | 'down' | 'left' | 'right' },
  x: number,
  y: number,
  w: number,
  h: number,
  maxCells: number,
): boolean {
  const reach = enemyLaneReach(world, e, maxCells)
  if (reach < 0) return false
  const di = dirIdx(e.dir)
  const dx = DIR_DX[di]!
  const dy = DIR_DY[di]!
  // muzzleOfTank(e)：炮口中心（与 shotSpawnAtX/Y + BULLET/2 同式，逐位一致）
  const mx = shotSpawnXAtDir(e.x, e.w, dx) + BULLET / 2
  const my = shotSpawnYAtDir(e.y, e.h, dy) + BULLET / 2
  for (let step = 0; step <= reach; step++) {
    const bx = mx + dx * step * CELL - BULLET / 2
    const by = my + dy * step * CELL - BULLET / 2
    if (bulletOverlapsTank(bx, by, x, y, w, h)) return true
  }
  return false
}

/** 像素矩形被多少辆存活敌车的炮口射线覆盖（按车去重，中性口径）。 */
export function laneCoverCountOnBox(
  world: World,
  x: number,
  y: number,
  w: number,
  h: number,
  maxCells = THREAT_LANE_MAX_CELLS,
): number {
  let n = 0
  const tanks = world.tanks
  for (let i = 0; i < tanks.length; i++) {
    const e = tanks[i]!
    if (!e.alive || e.allegiance !== 'enemy' || e.spawnTimer > 0) continue
    if (enemyLaneCoversBox(world, e, x, y, w, h, maxCells)) n += 1
  }
  return n
}

/** 2×2 足迹格（左上角格）被多少辆敌车炮口覆盖。 */
export function laneCoverCountOnCell(
  world: World,
  cell: Cell,
  maxCells = THREAT_LANE_MAX_CELLS,
): number {
  return laneCoverCountOnBox(world, cell.col * CELL, cell.row * CELL, CELL * 2, CELL * 2, maxCells)
}

/**
 * 玩家当前 2×2 足迹是否只被一辆「开火不慢于玩家」的敌车炮口覆盖（规则 4：可对枪）。
 * 判据是开火频率而非 kind（用户口径 2026-12-28）：power 只是当前射速最快的那类，
 * 未来 mod 可能改数值或加新类型，统一用 `fireCooldown` 比较。
 */
export function singleNonPowerLaneCover(
  world: World,
  player: Tank,
  maxCells = THREAT_LANE_MAX_CELLS,
): boolean {
  let count = 0
  const tanks = world.allTanks
  for (let i = 0; i < tanks.length; i++) {
    const e = tanks[i]!
    if (!e.alive || e.allegiance !== 'enemy' || e.spawnTimer > 0) continue
    if (!enemyLaneCoversBox(world, e, player.x, player.y, player.w, player.h, maxCells)) continue
    if (!(e.fireCooldown >= player.fireCooldown)) return false
    count += 1
    if (count > 1) return false
  }
  return count === 1
}

/** 只被一个「开火不慢于玩家」的炮口覆盖时返回那辆车；0 个 / ≥2 个 / 更快目标覆盖返回 null。 */
export function singleNonPowerLaneCoverTank(
  world: World,
  player: Tank,
  maxCells = THREAT_LANE_MAX_CELLS,
): Tank | null {
  let cover: Tank | null = null
  const tanks = world.allTanks
  for (let i = 0; i < tanks.length; i++) {
    const e = tanks[i]!
    if (!e.alive || e.allegiance !== 'enemy' || e.spawnTimer > 0) continue
    if (!enemyLaneCoversBox(world, e, player.x, player.y, player.w, player.h, maxCells)) continue
    if (cover || !(e.fireCooldown >= player.fireCooldown)) return null
    cover = e
  }
  return cover
}

/**
 * 已进入 ≥2 个炮口覆盖时，找能**降低覆盖数**的横向脱离方向（垂直于炮口轴线）。
 * 规则 5：同一行/列多个炮口朝向玩家 ⇒ 尽快横向离开，不继续沿轴线站着。
 */
/** 只被一辆敌车炮口覆盖时返回那辆车（任意 kind；不含直击基地的裸奔弹道）；0 或 ≥2 辆返回 null。 */
export function singleEnemyLaneCoverTank(
  world: World,
  player: Tank,
  maxCells = THREAT_LANE_MAX_CELLS,
): Tank | null {
  let cover: Tank | null = null
  const tanks = world.allTanks
  for (let i = 0; i < tanks.length; i++) {
    const e = tanks[i]!
    if (!e.alive || e.allegiance !== 'enemy' || e.spawnTimer > 0) continue
    if (laneAhead(world, e) === 'base') continue
    if (!enemyLaneCoversBox(world, e, player.x, player.y, player.w, player.h, maxCells)) continue
    if (cover) return null
    cover = e
  }
  return cover
}

/**
 * 玩家是否正**面朝**唯一覆盖自己的敌车（同轴、横向误差 < 半格、朝向指向敌车）。
 * 背对/侧对/错身时为 false：此时「站定对枪 / 对齐对枪」不成立，应脱离开火轴线。
 */
export function facingSingleLaneCover(
  world: World,
  player: Tank,
  maxCells = THREAT_LANE_MAX_CELLS,
): boolean {
  const e = singleEnemyLaneCoverTank(world, player, maxCells)
  if (!e) return false
  const ev = DIR_VECTORS[e.dir]
  const pv = DIR_VECTORS[player.dir]
  const vertical = ev.dx === 0
  const pcx = player.x + player.w / 2
  const pcy = player.y + player.h / 2
  const ecx = e.x + e.w / 2
  const ecy = e.y + e.h / 2
  if (vertical) {
    if (pv.dx !== 0) return false
    if (Math.abs(pcx - ecx) >= CELL / 2) return false
    return (ecy - pcy) * pv.dy > 0
  }
  if (pv.dy !== 0) return false
  if (Math.abs(pcy - ecy) >= CELL / 2) return false
  return (ecx - pcx) * pv.dx > 0
}

/** 本拍沿 dir 移动后（引擎垂直轴 snap）的落点足迹被多少辆敌车炮口覆盖。 */
export function stepLaneCoverCount(
  world: World,
  player: Tank,
  dir: Direction,
  maxCells = THREAT_LANE_MAX_CELLS,
): number {
  if (!player.alive) return 0
  const v = DIR_VECTORS[dir]
  let x = player.x
  let y = player.y
  if (v.dx !== 0 && v.dy === 0) y = Math.round(y / CELL) * CELL
  else if (v.dy !== 0 && v.dx === 0) x = Math.round(x / CELL) * CELL
  x += v.dx * CELL
  y += v.dy * CELL
  if (x < 0 || y < 0 || x + player.w > GRID * CELL || y + player.h > GRID * CELL) return 0
  return laneCoverCountOnBox(world, x, y, player.w, player.h, maxCells)
}

/**
 * 本拍沿 dir 移动是否会从「<2 条火线覆盖」切入「≥2 条敌车炮口火线覆盖」的格
 * （按引擎垂直轴 snap 后的落点足迹判定）。用于非 DEFEND 移动 HUNT 的入口门。
 */
export function stepEntersMultiLane(
  world: World,
  player: Tank,
  dir: Direction,
  maxCells = THREAT_LANE_MAX_CELLS,
): boolean {
  if (!player.alive) return false
  if (laneCoverCountOnBox(world, player.x, player.y, player.w, player.h, maxCells) >= 2)
    return false
  return stepLaneCoverCount(world, player, dir, maxCells) >= 2
}

/** 仅统计即将开火（≤readyTicks）的敌车炮口覆盖数。 */
function laneCoverCountOnBoxHot(
  world: World,
  x: number,
  y: number,
  w: number,
  h: number,
  readyTicks: number,
  maxCells: number,
): number {
  let n = 0
  const tanks = world.tanks
  for (let i = 0; i < tanks.length; i++) {
    const e = tanks[i]!
    if (!e.alive || e.allegiance !== 'enemy' || e.spawnTimer > 0) continue
    if (fireReadyInTicks(world, e) > readyTicks) continue
    if (enemyLaneCoversBox(world, e, x, y, w, h, maxCells)) n += 1
  }
  return n
}

/** 本拍沿 dir 移动后的落点（snap 后）被多少辆即将开火的敌车炮口覆盖。 */
export function stepLaneCoverCountHot(
  world: World,
  player: Tank,
  dir: Direction,
  readyTicks = 24,
  maxCells = THREAT_LANE_MAX_CELLS,
): number {
  if (!player.alive) return 0
  const v = DIR_VECTORS[dir]
  let x = player.x
  let y = player.y
  if (v.dx !== 0 && v.dy === 0) y = Math.round(y / CELL) * CELL
  else if (v.dy !== 0 && v.dx === 0) x = Math.round(x / CELL) * CELL
  x += v.dx * CELL
  y += v.dy * CELL
  if (x < 0 || y < 0 || x + player.w > GRID * CELL || y + player.h > GRID * CELL) return 0
  return laneCoverCountOnBoxHot(world, x, y, player.w, player.h, readyTicks, maxCells)
}

/** 本拍沿 dir 移动是否会切入 ≥2 辆**即将开火**敌车的炮口火线覆盖。 */
export function stepEntersMultiLaneHot(
  world: World,
  player: Tank,
  dir: Direction,
  readyTicks = 24,
  maxCells = THREAT_LANE_MAX_CELLS,
): boolean {
  if (!player.alive) return false
  if (
    laneCoverCountOnBoxHot(world, player.x, player.y, player.w, player.h, readyTicks, maxCells) >= 2
  )
    return false
  return stepLaneCoverCountHot(world, player, dir, readyTicks, maxCells) >= 2
}

export function multiLaneEscapeDir(
  world: World,
  player: Tank,
  canStep?: (dir: Direction) => boolean,
  maxCells = THREAT_LANE_MAX_CELLS,
): Direction | null {
  let count = 0
  let vertical = false
  let horizontal = false
  let axisSum = 0
  let axisN = 0
  const tanks = world.allTanks
  for (let i = 0; i < tanks.length; i++) {
    const e = tanks[i]!
    if (!e.alive || e.allegiance !== 'enemy' || e.spawnTimer > 0) continue
    if (laneAhead(world, e) === 'base') continue
    if (!enemyLaneCoversBox(world, e, player.x, player.y, player.w, player.h, maxCells)) continue
    count += 1
    const v = DIR_VECTORS[e.dir]
    const m = muzzleOfTank(e)
    if (v.dx === 0) {
      vertical = true
      axisSum += m.x
    } else {
      horizontal = true
      axisSum += m.y
    }
    axisN += 1
  }
  if (count < 2) return null
  const axis = axisN > 0 ? axisSum / axisN : 0
  const pcx = player.x + player.w / 2
  const pcy = player.y + player.h / 2
  let best: Direction | null = null
  let bestCount = count
  let bestTie = -Infinity
  const consider = (d: Direction): void => {
    if (canStep && !canStep(d)) return
    const v = DIR_VECTORS[d]
    const nx = player.x + v.dx * CELL
    const ny = player.y + v.dy * CELL
    const c = laneCoverCountOnBox(world, nx, ny, player.w, player.h, maxCells)
    const tie =
      vertical && (d === 'left' || d === 'right')
        ? v.dx * (pcx - axis)
        : horizontal && (d === 'up' || d === 'down')
          ? v.dy * (pcy - axis)
          : 0
    if (c < bestCount || (c === bestCount && c < count && tie > bestTie)) {
      bestCount = c
      bestTie = tie
      best = d
    }
  }
  if (vertical) {
    consider('left')
    consider('right')
  }
  if (horizontal) {
    consider('up')
    consider('down')
  }
  return best
}

/**
 * 单辆非 power 敌车炮口覆盖玩家时，把车体沿垂直轴挪到与敌车**同一像素列/行**
 * （弹丸轴线重合 → 对枪时两发对撞）；已对齐返回 null。
 * 对齐方向被地形挡住时退而求其次：朝远离炮口轴线一侧脱离。
 */
export function duelAlignDir(
  world: World,
  player: Tank,
  canStep?: (dir: Direction) => boolean,
  maxCells = THREAT_LANE_MAX_CELLS,
): Direction | null {
  let cover: Tank | null = null
  let count = 0
  const tanks = world.allTanks
  for (let i = 0; i < tanks.length; i++) {
    const e = tanks[i]!
    if (!e.alive || e.allegiance !== 'enemy' || e.spawnTimer > 0) continue
    if (laneAhead(world, e) === 'base') continue
    if (!enemyLaneCoversBox(world, e, player.x, player.y, player.w, player.h, maxCells)) continue
    count += 1
    cover = e
    if (count > 1) return null
  }
  if (!cover || !(cover.fireCooldown >= player.fireCooldown)) return null
  const v = DIR_VECTORS[cover.dir]
  const vertical = v.dx === 0
  const cur = vertical ? player.x : player.y
  const target = vertical ? cover.x : cover.y
  const delta = target - cur
  if (Math.abs(delta) <= 2) return null
  const want: Direction = vertical ? (delta > 0 ? 'right' : 'left') : delta > 0 ? 'down' : 'up'
  if (!canStep || canStep(want)) return want
  const away: Direction = vertical ? (delta > 0 ? 'left' : 'right') : delta > 0 ? 'up' : 'down'
  if (!canStep || canStep(away)) return away
  return null
}

/**
 * 「横扫脱离弹道」：有一发敌方子弹正沿轴线飞来、将在 ≥`minTicks` 拍后穿过玩家、
 * 且玩家中心离这条弹道 < `clearancePx` 时，返回**离开弹道那一侧**的横移方向。
 *
 * 为什么需要它（2026-12-11 量出来，不是猜的；`tmp/hunt-shot-probe2.ts`，hunt1 1,143 段配对）：
 *   · 敌人按计时器沿**自身朝向**开火，不瞄玩家 ⇒ 一发是否命中 = 开火那刻玩家是否压在炮口轴线上；
 *   · 弹道无遮挡、开火时玩家在轴线 ±18px 内的弹：**人类中 41%，执行器中 72%**；
 *     人类在子弹飞行的 15–30 拍里横移 1.5–3 格走出轴线，执行器一步不挪（`dodge-l0` 只在
 *     子弹 3 格内、且按「中心离开 12px」判安全 —— 2×2 坦克要 ≥26px 才真正出弹道）。
 *
 * 物理约束（也是 `--lane-step` 单步版失败的原因）：坦克半宽 16px + 弹半宽 2px ⇒ 中心离轴线
 * 至少要 ~26px（1.6 格）才不出命中框，缺省取 32px（一个车身宽，留余量）。所以触发时必须有
 * **下一个整格**可走，且到达还剩足够拍数。
 *
 * 无分配（AGENTS §14.1）：只遍历 `world.bullets`，不建数组。
 */
export function evadeDir(
  world: World,
  player: Tank,
  opts?: {
    /** 安全横向净空（px，玩家中心到弹道中线）。 */
    clearancePx?: number
    /** 至少还剩这么多拍才值得横移（更近就来不及）。 */
    minTicks?: number
    /** 只关心这么远以内的弹（格）。 */
    maxCells?: number
    /** 为 true 时远离弹心侧不可走即返回 null，不回退朝弹心方向横穿。 */
    noInward?: boolean
    /** 候选方向过滤（引擎这一拍真的会执行吗）；缺省全许可。 */
    canStep?: (dir: Direction) => boolean
    /**
     * 两侧都可走时的偏好分（越大越优先；缺省「离开弹道那一侧」优先）。
     * 注意：执行器**不传**它 —— 试过「离目标更近的那侧优先」，hunt1 damage 反而回到 43,108
     * （安全优先于路线）。入口留给其它场景复用。
     */
    score?: (dir: Direction) => number
  },
): Direction | null {
  const clearance = opts?.clearancePx ?? EVADE_CLEARANCE_PX
  const minTicks = opts?.minTicks ?? EVADE_MIN_TICKS
  const maxCells = opts?.maxCells ?? EVADE_MAX_CELLS
  const canStep = opts?.canStep
  const pcx = player.x + player.w / 2
  const pcy = player.y + player.h / 2
  const bullets = world.bullets
  let bestArrival = Infinity
  let bestDir: Direction | null = null
  for (let i = 0; i < bullets.length; i++) {
    const b = bullets[i]!
    if (!b.alive || b.isPlayer || b.allegiance !== 'enemy') continue
    if (isBaseBoundBullet(world, b)) continue
    const v = DIR_VECTORS[b.dir]
    const speed = b.speed > 0.1 ? b.speed : 1
    const bcx = b.x + b.w / 2
    const bcy = b.y + b.h / 2
    const vertical = v.dx === 0
    // 有符号横向偏移：> 0 ⇒ 玩家在弹道的正方向一侧（右 / 下）。
    const off = vertical ? pcx - bcx : pcy - bcy
    if (Math.abs(off) >= clearance) continue
    const fwd = vertical ? (pcy - bcy) * v.dy : (pcx - bcx) * v.dx
    if (fwd <= 0 || fwd > maxCells * CELL) continue
    const arrival = fwd / speed
    if (arrival < minTicks || arrival >= bestArrival) continue
    // 弹道先撞墙 ⇒ 这发到不了我这里，不用躲。仅当按 6px 弹盒逐拍「先地形后车体」推进
    // 确实会先打中玩家当前盒时，不信弹心单点探墙（防侧悬弹误判安全）；
    // 打不中玩家盒的近擦弹保持旧 `axisBlocked` 口径，避免 32px 净空轻推扰动无关路线。
    if (
      !bulletHitsBoxBeforeTerrain(world, b, player) &&
      axisBlocked(world, bcx, bcy, vertical ? 0 : v.dx, vertical ? v.dy : 0, fwd)
    )
      continue
    const pick = offAxisStep(vertical, off, canStep, opts?.score, opts?.noInward)
    if (!pick) continue
    bestDir = pick
    bestArrival = arrival
  }
  return bestDir
}

/**
 * 「枪口即将开火」预判：某辆存活敌车**现在就快能开火**（冷却剩余 ≤ `readyTicks`），而玩家正压在
 * 它的炮口轴线上（±`clearancePx`、前方 ≤`maxCells` 格、弹道无遮挡）⇒ 返回离开轴线那一侧的
 * 横移方向。比 `evadeDir` 早 15–30 拍，用来对付「子弹出来再挪已经晚了」的近距枪口。
 *
 * 为什么要预判（按 hunt-gap「目标全死即停」口径复算，`tmp/parked-attrib.ts` + `hunt-shot-probe2.ts`）：
 * 执行器 421 次受击里 **378（90%）发生在移动中**，其中「停着挨打」只占 7% ⇒ 缺口是
 * **走在/走进敌人轴线上**，而不是站着不动。敌人按 `fireTimer` 开火、`shouldFireInDir` 只在玩家
 * 落在该朝向扫描线上时放行，所以「它在轴线前方 + 它快能开火」就是下一次受击的前兆。
 */
export function readyMuzzleDir(
  world: World,
  player: Tank,
  opts?: {
    /** 安全横向净空（px，玩家中心到枪口轴线）。 */
    clearancePx?: number
    /** 只关心这么近的枪口（格）。 */
    maxCells?: number
    /** 只关心这么远的枪口（格）：贴脸（≤3 格）躲不掉、也不该躲，先打完这一枪。 */
    minCells?: number
    /** 冷却剩余 ≤ 这么多拍才躲（0 = 现在就能开火）。 */
    readyTicks?: number
    /**
     * 本拍打算走的方向（null = 站定）。给了就只对「沿该轴线走 / 站定」触发：
     * 敌人只在玩家落在扫描线上时开火，**横穿**轴线只是一两拍的事、横移毫无收益；
     * 真正危险的是**沿着**轴线走（长时间留在扫描线上）。
     */
    moveDir?: Direction | null
    /** 走位模式：任何（缺省）· 只沿轴 · 只站定（见 `moveDir`）。 */
    moveMode?: 'any' | 'along' | 'stand'
    /** 候选方向过滤（引擎这一拍真的会执行吗）；缺省全许可。 */
    canStep?: (dir: Direction) => boolean
    /** 两侧都可走时的偏好分（越大越优先；缺省「离开轴线那一侧」优先）。 */
    score?: (dir: Direction) => number
    /** 除轴线偏移外还要求真实命中框（当前或转向 snap 后足迹）落在弹带里——过滤 19..31px 擦边假警报。 */
    requireBox?: boolean
  },
): Direction | null {
  const clearance = opts?.clearancePx ?? EVADE_CLEARANCE_PX
  const maxCells = opts?.maxCells ?? EVADE_MUZZLE_CELLS
  const minCells = opts?.minCells ?? 0
  const readyTicks = opts?.readyTicks ?? EVADE_MUZZLE_READY_TICKS
  const canStep = opts?.canStep
  const pcx = player.x + player.w / 2
  const pcy = player.y + player.h / 2
  const tanks = world.allTanks
  let bestLeft = Infinity
  let bestDir: Direction | null = null
  for (let i = 0; i < tanks.length; i++) {
    const e = tanks[i]!
    if (!e.alive || e.allegiance !== 'enemy' || e.spawnTimer > 0) continue
    // 炮口直射基地（裸奔弹道）⇒ 这发是给基地的，不提前规避。
    if (laneAhead(world, e) === 'base') continue
    const left = fireReadyInTicks(world, e)
    if (left > readyTicks || left >= bestLeft) continue
    const v = DIR_VECTORS[e.dir]
    const m = muzzleOfTank(e)
    const vertical = v.dx === 0
    const mode = opts?.moveMode ?? 'along'
    const md = opts?.moveDir ?? null
    if (mode === 'stand') {
      if (md !== null) continue
    } else if (mode === 'along') {
      if (md !== null) {
        const along = md === 'up' || md === 'down' ? vertical : !vertical
        if (!along) continue
      }
    }
    const off = vertical ? pcx - m.x : pcy - m.y
    if (Math.abs(off) >= clearance) continue
    const fwd = vertical ? (pcy - m.y) * v.dy : (pcx - m.x) * v.dx
    if (fwd <= 0 || fwd > maxCells * CELL) continue
    if (minCells > 0 && fwd < minCells * CELL) continue
    if (axisBlocked(world, m.x, m.y, v.dx, v.dy, fwd)) continue
    if (opts?.requireBox) {
      const sx = vertical ? player.x : Math.round(player.x / CELL) * CELL
      const sy = vertical ? Math.round(player.y / CELL) * CELL : player.y
      if (
        !enemyLaneCoversBox(world, e, player.x, player.y, player.w, player.h, maxCells) &&
        !enemyLaneCoversBox(world, e, sx, sy, player.w, player.h, maxCells)
      )
        continue
    }
    const pick = offAxisStep(vertical, off, canStep, opts?.score)
    if (!pick) continue
    bestDir = pick
    bestLeft = left
  }
  return bestDir
}

/**
 * 就绪枪口脱离 latch 的保持判据（hard-s08 问题1 t649 深层根因）：玩家当前足迹或换轴转向时
 * 引擎会 snap 到的足迹（垂直轴 snap 到 16 倍数）是否仍在某辆同轴敌车的炮口弹带里。
 * latch 按住脱离方向直到两者都不再被覆盖（≈真实 6px 弹带命中框，而不是 32px 预瞄余量），
 * 之后才释放并恢复冷却，避免「1px 横移被 SHOOT forceMove 覆写 + 转向 snap 回弹带」。
 */
export function muzzleEscapeStillNeeded(
  world: World,
  player: Tank,
  latchDir: Direction,
  maxCells = EVADE_MUZZLE_CELLS,
): boolean {
  const verticalEscape = latchDir === 'up' || latchDir === 'down'
  // 竖躲时下一步转横轴会 snap y；横躲时下一步转竖轴会 snap x。
  const sx = verticalEscape ? player.x : Math.round(player.x / CELL) * CELL
  const sy = verticalEscape ? Math.round(player.y / CELL) * CELL : player.y
  const tanks = world.allTanks
  for (let i = 0; i < tanks.length; i++) {
    const e = tanks[i]!
    if (!e.alive || e.allegiance !== 'enemy' || e.spawnTimer > 0) continue
    const eVertical = e.dir === 'up' || e.dir === 'down'
    // 只关心垂直于脱离方向的炮口轴：竖躲只看横射敌车，横躲只看竖射敌车。
    if (eVertical === verticalEscape) continue
    if (laneAhead(world, e) === 'base') continue
    if (enemyLaneCoversBox(world, e, player.x, player.y, player.w, player.h, maxCells)) return true
    if (enemyLaneCoversBox(world, e, sx, sy, player.w, player.h, maxCells)) return true
  }
  return false
}

/** 离下一次能开火还有几拍（0 = 现在就能打；无冷却视为 0）。 */
function fireReadyInTicks(world: World, t: Tank): number {
  const iv = t.nextFireInterval ?? 0
  if (!(iv > 0)) return 0
  const since = world.frame * TICK_MS - (t.lastFire ?? -9999)
  if (since >= iv) return 0
  return Math.ceil((iv - since) / TICK_MS)
}

/**
 * 「离开轴线那一侧」的选择：`off` 有符号（> 0 ⇒ 玩家在轴的正方向一侧）。
 * 两侧都走得了时按 `score` 择优（缺省优先离开轴线那一侧）。
 */
function offAxisStep(
  vertical: boolean,
  off: number,
  canStep: ((dir: Direction) => boolean) | undefined,
  score: ((dir: Direction) => number) | undefined,
  noInward = false,
): Direction | null {
  const first: Direction = vertical ? (off > 0 ? 'right' : 'left') : off > 0 ? 'down' : 'up'
  const second: Direction = vertical ? (off > 0 ? 'left' : 'right') : off > 0 ? 'up' : 'down'
  const firstOk = !canStep || canStep(first)
  const secondOk = canStep ? canStep(second) : true
  if (firstOk && secondOk) {
    const s1 = score ? score(first) : 1
    const s2 = score ? score(second) : 0
    return s2 > s1 ? second : first
  }
  if (firstOk) return first
  if (!noInward && secondOk) return second
  return null
}

/**
 * 在飞弹沿当前轨迹推进，是否会在撞地形/越界**之前**与玩家当前盒重叠（只读、零分配）。
 * 与引擎 `updateBullets` 逐拍对齐：每拍先按 `b.speed` 前进 → 越界停弹 →
 * 地形按 `[x, x+w-1]×[y, y+h-1]` 覆盖格判定并先于坦克结算 → 再判与玩家盒 AABB 重叠。
 * 只供 `evadeDir` 区分「真实命中当前盒但弹心探墙误判挡弹」与「普通擦边弹」；
 * `readyMuzzleDir` 与擦边弹仍用旧单格点探 `axisBlocked`。
 */
function bulletHitsBoxBeforeTerrain(
  world: World,
  b: { x: number; y: number; w: number; h: number; dir: Direction; speed: number },
  player: Tank,
): boolean {
  const v = DIR_VECTORS[b.dir]
  const bs = b.speed > 0.1 ? b.speed : 1
  const vertical = v.dx === 0
  const field = GRID * CELL
  // 子弹越过玩家远端所需的拍数上界（越过仍没重叠盒子即不会命中当前站位）。
  const span = vertical
    ? v.dy > 0
      ? player.y + player.h - b.y
      : b.y + b.h - player.y
    : v.dx > 0
      ? player.x + player.w - b.x
      : b.x + b.w - player.x
  const maxSteps = Math.max(1, Math.min(256, Math.ceil(span / bs)))
  const grid = world.tileMap.grid
  let bx = b.x
  let by = b.y
  for (let t = 1; t <= maxSteps; t++) {
    bx += v.dx * bs
    by += v.dy * bs
    if (bx < 0 || by < 0 || bx > field || by > field) return false
    const c0 = Math.floor(bx / CELL)
    const c1 = Math.floor((bx + b.w - 1) / CELL)
    const r0 = Math.floor(by / CELL)
    const r1 = Math.floor((by + b.h - 1) / CELL)
    for (let r = r0; r <= r1; r++) {
      if (r < 0 || r >= GRID) return false
      const grow = grid[r]!
      for (let c = c0; c <= c1; c++) {
        if (c < 0 || c >= GRID) return false
        const tile = grow[c]!
        if (tile === 'brick' || tile === 'steel' || tile === 'base') return false
      }
    }
    if (
      bx < player.x + player.w &&
      bx + b.w > player.x &&
      by < player.y + player.h &&
      by + b.h > player.y
    ) {
      return true
    }
  }
  return false
}

/** 沿弹道 `fwd` px 内是否先撞到砖/钢/基地（子弹到不了玩家）。 */
function axisBlocked(
  world: World,
  x0: number,
  y0: number,
  dx: number,
  dy: number,
  fwd: number,
): boolean {
  const steps = Math.ceil(fwd / 4)
  for (let s = 1; s <= steps; s++) {
    const px = x0 + dx * (s * 4)
    const py = y0 + dy * (s * 4)
    const t = world.tileMap.get(Math.floor(px / CELL), Math.floor(py / CELL))
    if (t === 'brick' || t === 'steel' || t === 'base') return true
  }
  return false
}

/**
 * `cell` 是否处在某个敌人的当前炮口射线内（未开的枪）——「别贴着别人枪口走」。
 * 只认**正前方**射线（敌人想打就得先转向，转向要时间），逐格检查直到被墙挡。
 */
/**
 * 炮口车道门（2026-12-11）：某个**即将开火**的敌车，其炮口射线会不会穿过候选落点的 2×2 足迹。
 *
 * 与 `threatAt` 的区别：`threatAt` 只看**已经在飞**的弹；这里看的是「弹还没出生、敌人马上要开火」。
 * 逐弹归因（`DECISIONS §2026-12-11-aimed1-breakdown`）显示 exec 的 aimed=1 受击 74% 发生在移动中、
 * 19% 是进线 1–5 拍就中弹，射手 80% 的目标是 `attackBase` —— 即玩家在选路时踩进了即将开火的车道。
 *
 * `readyTicks` = 离下一次开火 ≤ 该拍数才算「即将」；`maxCells` = 炮口射线最多扫几格（中途砖/钢挡住即止）。
 */
export function imminentMuzzleLane(
  world: World,
  cell: Cell,
  readyTicks = 8,
  maxCells = THREAT_LANE_MAX_CELLS,
  allowBaseLane = false,
): boolean {
  const nowMs = world.frame * TICK_MS
  const tanks = world.allTanks
  for (let i = 0; i < tanks.length; i++) {
    const e = tanks[i]!
    if (!e.alive || e.allegiance !== 'enemy' || e.spawnTimer > 0) continue
    const left = e.aiState?.fireTimer ?? e.nextFireInterval ?? 0
    const leftMs = e.aiState?.fireTimer !== undefined ? left : left - (nowMs - (e.lastFire ?? -1e9))
    if (leftMs > readyTicks * TICK_MS) continue
    // 用户口径（2026-12-11）：别用「环墙剩几格」这种全局代理量，要看**这辆车**的炮口
    // 是否真的能打到基地、中间还有没有砖。若这条弹道已经裸奔（laneAhead === 'base'），
    // 车身挡在这条线上是有价值的（人类会这么做），就不要把这个车道当危险格躲开。
    if (allowBaseLane && laneAhead(world, e) === 'base') continue
    if (
      enemyLaneCoversBox(world, e, cell.col * CELL, cell.row * CELL, CELL * 2, CELL * 2, maxCells)
    )
      return true
  }
  return false
}

export function inEnemyLane(world: World, cell: Cell, maxCells = THREAT_LANE_MAX_CELLS): boolean {
  // 保持单格口径（调用方 `laneCoversFootprint` / `laneCoversLeading` 已自行展开 2×2 足迹）；
  // 需要足印口径的调用方用 `laneCoverCountOnCell` / `laneCoverCountOnBox`。
  const tanks = world.allTanks
  for (let i = 0; i < tanks.length; i++) {
    const e = tanks[i]!
    if (!e.alive || e.allegiance !== 'enemy' || e.spawnTimer > 0) continue
    if (enemyLaneCovers(world, e, cell, maxCells)) return true
  }
  return false
}

/**
 * 近距行列对齐对枪判定（2026-12-19 g36 0:17 用户口径）：
 *   · 敌车炮口正压着玩家 2×2 足迹（6px 弹带几何 `enemyLaneCoversBox`）；
 *   · 玩家与敌车在垂直于炮口轴线方向对齐（中心偏移 < CELL/2，与 `hitFaceScore` 正面对齐同口径）；
 *   · 两车车体间隙（曼哈顿，px）≤ 3 格；
 *   · 敌车非 power。
 * 满足 ⇒ 优先开火对枪，不横向脱离。返回最近的该敌车（没有 = null）。只读、零分配。
 */
export function closeAlignedDuelEnemy(world: World, player: Tank): Tank | null {
  let best: Tank | null = null
  let bestGap = Infinity
  const pcx = player.x + player.w / 2
  const pcy = player.y + player.h / 2
  const tanks = world.allTanks
  for (let i = 0; i < tanks.length; i++) {
    const e = tanks[i]!
    if (!e.alive || e.allegiance !== 'enemy' || e.spawnTimer > 0) continue
    // 对枪判据比开火频率不比 kind/damage（用户口径 2026-12-28）：目标开火更快则交换必亏。
    if (!(e.fireCooldown >= player.fireCooldown)) continue
    const v = DIR_VECTORS[e.dir]
    const vertical = v.dx === 0
    const perp = vertical ? Math.abs(pcx - (e.x + e.w / 2)) : Math.abs(pcy - (e.y + e.h / 2))
    if (perp >= CELL / 2) continue
    const gapX = Math.max(0, e.x - (player.x + player.w), player.x - (e.x + e.w))
    const gapY = Math.max(0, e.y - (player.y + player.h), player.y - (e.y + e.h))
    const gap = gapX + gapY
    if (gap > 3 * CELL || gap >= bestGap) continue
    if (!enemyLaneCoversBox(world, e, player.x, player.y, player.w, player.h)) continue
    bestGap = gap
    best = e
  }
  return best
}

/**
 * 守家站定对枪目标（s34-t87 t4780 用户口径）：单辆非 power 敌车炮口覆盖玩家、
 * 与玩家垂直方向对齐、车距 ≤ `maxGapCells` 格，且玩家此刻朝它开火有真实（live）命中解。
 * 满足 ⇒ 玩家应站住对枪/对消（尤其炮弹继续飞会打进自家环墙/基地时），不横向躲闪。
 * 只读、零分配；没有返回 null。
 */
export function alignedDuelShotEnemy(world: World, player: Tank, maxGapCells = 8): Tank | null {
  let best: Tank | null = null
  let bestGap = Infinity
  const pcx = player.x + player.w / 2
  const pcy = player.y + player.h / 2
  const bv = nextShotSpeed(world, player)
  const tanks = world.allTanks
  for (let i = 0; i < tanks.length; i++) {
    const e = tanks[i]!
    if (!e.alive || e.allegiance !== 'enemy' || e.spawnTimer > 0) continue
    // 对枪判据比开火频率不比 kind/damage（用户口径 2026-12-28）：目标开火更快则不站住换血。
    if (!(e.fireCooldown >= player.fireCooldown)) continue
    const v = DIR_VECTORS[e.dir]
    const vertical = v.dx === 0
    const perp = vertical ? Math.abs(pcx - (e.x + e.w / 2)) : Math.abs(pcy - (e.y + e.h / 2))
    if (perp >= CELL / 2) continue
    const gapX = Math.max(0, e.x - (player.x + player.w), player.x - (e.x + e.w))
    const gapY = Math.max(0, e.y - (player.y + player.h), player.y - (e.y + e.h))
    const gap = gapX + gapY
    if (gap > maxGapCells * CELL || gap >= bestGap) continue
    if (!enemyLaneCoversBox(world, e, player.x, player.y, player.w, player.h)) continue
    const face = OPPOSITE[e.dir]
    if (baseInLine(world, player, face)) continue
    let evx = e.vx
    let evy = e.vy
    if (Math.hypot(evx, evy) < 0.05 && e.moving) {
      evx = v.dx * e.speed
      evy = v.dy * e.speed
    }
    if (
      predictHitTickAt(
        world,
        player.x,
        player.y,
        player.w,
        player.h,
        bv,
        e,
        face,
        false,
        0,
        evx,
        evy,
      ) < 0
    ) {
      continue
    }
    bestGap = gap
    best = e
  }
  return best
}

/** 坦克 2×2 足迹在像素位置 (x,y) 是否压到阻挡地形（砖/钢/水/基地或出界）。 */
function tankFootprintBlocked(world: World, x: number, y: number, w: number, h: number): boolean {
  const c0 = Math.floor(x / CELL)
  const c1 = Math.floor((x + w - 1) / CELL)
  const r0 = Math.floor(y / CELL)
  const r1 = Math.floor((y + h - 1) / CELL)
  for (let r = r0; r <= r1; r++) {
    for (let c = c0; c <= c1; c++) {
      if (c < 0 || r < 0 || c >= GRID || r >= GRID) return true
      const t = world.tileMap.grid[r]![c]!
      if (t === 'brick' || t === 'steel' || t === 'water' || t === 'base') return true
    }
  }
  return false
}

/**
 * 敌车直行至死胡同预测（2026-12-19 g36 0:13 用户口径）：
 * 敌车沿当前轴向前进，在 `maxTicks` 拍内会撞上地形，且停位在垂直轴的两个方向都被地形封死
 * （只能原路退回）⇒ 返回它「大概率立即回头」后的方向（当前方向反向）；否则 null。
 * 纯几何、只读 World、零分配。
 */
export function deadEndReverseDir(world: World, enemy: Tank, maxTicks = 24): Direction | null {
  if (!enemy.alive || enemy.allegiance !== 'enemy') return null
  let vx = enemy.vx
  let vy = enemy.vy
  if (Math.hypot(vx, vy) <= 0.05) {
    if (!enemy.moving) return null
    const d = DIR_VECTORS[enemy.dir]
    vx = d.dx * enemy.speed
    vy = d.dy * enemy.speed
  }
  if (Math.abs(vx) > 0.05 && Math.abs(vy) > 0.05) return null
  if (Math.abs(vx) <= 0.05 && Math.abs(vy) <= 0.05) return null
  const horizontal = Math.abs(vx) > Math.abs(vy)
  const dir: Direction = horizontal ? (vx > 0 ? 'right' : 'left') : vy > 0 ? 'down' : 'up'
  let x = enemy.x
  let y = enemy.y
  let blocked = false
  for (let t = 0; t < maxTicks; t++) {
    const nx = x + vx
    const ny = y + vy
    if (tankFootprintBlocked(world, nx, ny, enemy.w, enemy.h)) {
      blocked = true
      break
    }
    x = nx
    y = ny
  }
  if (!blocked) return null
  const ox = horizontal ? 0 : CELL
  const oy = horizontal ? CELL : 0
  const perpA = tankFootprintBlocked(world, x - ox, y - oy, enemy.w, enemy.h)
  const perpB = tankFootprintBlocked(world, x + ox, y + oy, enemy.w, enemy.h)
  if (!perpA || !perpB) return null
  return dir === 'left' ? 'right' : dir === 'right' ? 'left' : dir === 'up' ? 'down' : 'up'
}

/**
 * 对齐后的射击线路是否无阻挡（g36 0:13 死胡同回头对枪）：沿敌车所在行/列扫砖/钢/基地，
 * 有阻挡时对齐后也开不出枪，不该触发锁位干站。纯几何、只读 World、零分配。
 */
export function alignedLaneClear(
  world: World,
  player: Tank,
  enemy: Tank,
  horizontal: boolean,
): boolean {
  const tm = world.tileMap
  const grid = tm.grid
  const blocks = (t: string): boolean => t === 'steel' || t === 'brick' || t === 'base'
  if (horizontal) {
    const cy = enemy.y + enemy.h / 2
    const rLo = Math.floor((cy - 3) / CELL)
    const rHi = Math.floor((cy + 3 - 0.001) / CELL)
    const pcx = player.x + player.w / 2
    const ecx = enemy.x + enemy.w / 2
    const dir = ecx >= pcx ? 1 : -1
    let x = pcx + dir * (player.w / 2)
    const end = ecx - dir * (enemy.w / 2)
    for (; dir > 0 ? x < end : x > end; x += dir * 4) {
      const c = Math.floor(x / CELL)
      if (c < 0 || c >= GRID) return false
      for (let r = rLo; r <= rHi; r++) {
        if (r < 0 || r >= GRID) return false
        if (blocks(grid[r]![c]!)) return false
      }
    }
    return true
  }
  const cx = enemy.x + enemy.w / 2
  const cLo = Math.floor((cx - 3) / CELL)
  const cHi = Math.floor((cx + 3 - 0.001) / CELL)
  const pcy = player.y + player.h / 2
  const ecy = enemy.y + enemy.h / 2
  const dir = ecy >= pcy ? 1 : -1
  let y = pcy + dir * (player.h / 2)
  const end = ecy - dir * (enemy.h / 2)
  for (; dir > 0 ? y < end : y > end; y += dir * 4) {
    const r = Math.floor(y / CELL)
    if (r < 0 || r >= GRID) return false
    for (let c = cLo; c <= cHi; c++) {
      if (c < 0 || c >= GRID) return false
      if (blocks(grid[r]![c]!)) return false
    }
  }
  return true
}

/**
 * 与敌车弹道「行/列对齐」的像素对齐方向（2026-12-19 g36 0:13 死胡同回头对枪）：
 * 横向敌车对齐 y、纵向敌车对齐 x，容差 2px（与 `duelAlignDir` 同口径）。已对齐返回 null。
 */
export function laneAlignDir(player: Tank, enemy: Tank): Direction | null {
  const v = DIR_VECTORS[enemy.dir]
  const vertical = v.dx === 0
  const cur = vertical ? player.x : player.y
  const target = vertical ? enemy.x : enemy.y
  const delta = target - cur
  if (Math.abs(delta) <= 2) return null
  return vertical ? (delta > 0 ? 'right' : 'left') : delta > 0 ? 'down' : 'up'
}

/**
 * 近距对峙（hard-s34-base-l2-t47 问题1 用户口径）：玩家准备转向朝近距离（≤5 格）
 * 非 power 敌车开火、且敌车炮口弹带正压着玩家车体时，若两车炮口垂直轴错开 >2px，
 * 应先沿垂直轴对齐到敌车同一 x/y（对齐后双方弹带重合，可对枪对消），而不是错开半格交换伤害。
 * 只读、零分配；已对齐 / 超距 / power / 未压线 ⇒ null。
 */
export function closeDuelAlignDir(
  world: World,
  player: Tank,
  enemy: Tank,
  maxGapCells = 5,
  maxCells = THREAT_LANE_MAX_CELLS,
): Direction | null {
  if (!player.alive || !enemy.alive || enemy.allegiance !== 'enemy' || enemy.spawnTimer > 0)
    return null
  // 对枪判据比开火频率不比 kind（用户口径 2026-12-28）：目标开火更快则不主动贴上去换血。
  if (!(enemy.fireCooldown >= player.fireCooldown)) return null
  if ((player.shieldTimer ?? 0) > 0 || world.freezeTimer > 0) return null
  const dx = enemy.x + enemy.w / 2 - (player.x + player.w / 2)
  const dy = enemy.y + enemy.h / 2 - (player.y + player.h / 2)
  const maxPx = maxGapCells * CELL
  if (dx * dx + dy * dy > maxPx * maxPx) return null
  if (!enemyLaneCoversBox(world, enemy, player.x, player.y, player.w, player.h, maxCells))
    return null
  // 引擎在转向/沿轴移动时把垂直轴 snap 到 16px 整格：按 snap 后的落位复核。
  // ① snap 后已与敌车对齐（差值 ≤2px）⇒ 直接转向开火即可，不需要横移；
  // ② snap 后已离开敌车 6px 弹带 ⇒ 不会中弹，也不需要先对齐。
  // （否则「转向本来就会对齐/离开」的对峙被误改成原地横移：id 1567 t426 满池回归。）
  const v = DIR_VECTORS[enemy.dir]
  const vertical = v.dx === 0
  const sx = vertical ? Math.round(player.x / CELL) * CELL : player.x
  const sy = vertical ? player.y : Math.round(player.y / CELL) * CELL
  const target = vertical ? enemy.x : enemy.y
  const snappedCur = vertical ? sx : sy
  if (Math.abs(target - snappedCur) <= 2) return null
  if (!enemyLaneCoversBox(world, enemy, sx, sy, player.w, player.h, maxCells)) return null
  return laneAlignDir(player, enemy)
}

/** 静止矩形在 [fromTick, toTick] 内是否会被敌弹（已有在飞弹 + 敌车下一发）击中。 */
function boxHitInWindow(
  world: World,
  boxX: number,
  boxY: number,
  w: number,
  h: number,
  fromTick: number,
  toTick: number,
  horizon: number,
): boolean {
  const bullets = world.bullets
  for (let i = 0; i < bullets.length; i++) {
    const b = bullets[i]!
    if (!b.alive || b.isPlayer || b.allegiance !== 'enemy') continue
    const v = DIR_VECTORS[b.dir]
    const bs = b.speed > 0.1 ? b.speed : 1
    let bx = b.x
    let by = b.y
    for (let t = 1; t <= horizon; t++) {
      bx += v.dx * bs
      by += v.dy * bs
      if (terrainBlocksBullet(world, bx, by)) break
      if (t < fromTick || t > toTick) continue
      if (bulletOverlapsTank(bx, by, boxX, boxY, w, h)) return true
    }
  }
  if (world.freezeTimer > 0 || world.empTimer > 0) return false
  const tanks = world.allTanks
  for (let i = 0; i < tanks.length; i++) {
    const e = tanks[i]!
    if (!e.alive || e.allegiance !== 'enemy' || e.spawnTimer > 0) continue
    const cd = fireReadyInTicks(world, e)
    if (cd > toTick || cd > horizon - 1) continue
    const v = DIR_VECTORS[e.dir]
    const bs = e.bulletSpeed > 0.1 ? e.bulletSpeed : 4
    let bx = shotSpawnAtX(e.x, e.w, e.dir)
    let by = shotSpawnAtY(e.y, e.h, e.dir)
    for (let t = cd; t <= horizon; t++) {
      if (t > cd) {
        bx += v.dx * bs
        by += v.dy * bs
      }
      if (terrainBlocksBullet(world, bx, by)) break
      if (t < fromTick || t > toTick) continue
      if (bulletOverlapsTank(bx, by, boxX, boxY, w, h)) return true
    }
  }
  return false
}

/** 静止矩形在未来 `horizon` 拍（1..horizon）内是否会被敌弹击中。 */
export function boxHitWithin(
  world: World,
  x: number,
  y: number,
  w: number,
  h: number,
  horizon: number,
): boolean {
  if (horizon <= 0) return false
  return boxHitInWindow(world, x, y, w, h, 1, horizon, horizon)
}

/**
 * 切入落点前的「未来 10 拍安全拍」计算（2026-12-19 g36 0:08 用户口径）：
 * 玩家在落点 `(cellCol, cellRow)` 的 2×2 足迹上，若在第 d 拍切入（d ∈ [0, horizon-1]），
 * 从 d 起 `horizon` 拍内是否会被敌弹（已有在飞弹 + 敌车下一发）击中。
 * 返回最早的安全切入延迟 d；若未来 horizon 拍内没有安全拍 ⇒ 返回 0（立即切入对枪）。
 * 纯查询、零分配。
 */
export function landingEntrySafeDelay(
  world: World,
  player: Tank,
  cellCol: number,
  cellRow: number,
  horizon = 10,
): number {
  const boxX = cellCol * CELL
  const boxY = cellRow * CELL
  const maxTick = 2 * horizon - 2
  for (let d = 0; d < horizon; d++) {
    if (!boxHitInWindow(world, boxX, boxY, player.w, player.h, d, d + horizon - 1, maxTick + 1)) {
      return d
    }
  }
  return 0
}

/**
 * 敌方炮口**弹丸中心**（与 `shot-model.shotSpawn` 同源：先取引擎出生点左上角，
 * 再 +BULLET/2 转成中心；调用方都按中心使用它）。
 */
function muzzleOfTank(t: {
  x: number
  y: number
  w: number
  h: number
  dir: 'up' | 'down' | 'left' | 'right'
}): {
  x: number
  y: number
} {
  return {
    x: shotSpawnAtX(t.x, t.w, t.dir) + BULLET / 2,
    y: shotSpawnAtY(t.y, t.h, t.dir) + BULLET / 2,
  }
}
