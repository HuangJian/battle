/**
 * shot-model.ts — Rule AI 开火命中预测的**唯一物理核心**（2026-12-18 重构）。
 *
 * 口径与引擎 `SimulationCombat.tryFire` + `updateBullets` 逐条对齐（纯函数，只读 World）：
 *   · 出生点（左上角）= 坦克中心 − BULLET/2 + dir · (w/2)     —— 与 `tryFire` 同一公式；
 *   · 每拍先移动 `bv`，再判越界 → 地形（6px 弹丸矩形覆盖的所有格）→ 敌方坦克 AABB；
 *   · 水/空不挡弹；钢/基地停弹（`bullet.power >= 2` 打钢仍停）；砖停弹，除非在途玩家弹
 *     在 `clearTick <= 当前拍` 时清掉（引擎 `updateBullets` 里新弹排在旧弹之后）；
 *   · 越界与引擎一致：`x < 0 || x > FIELD || y < 0 || y > FIELD` 先判，格子越界按阻挡；
 *   · 敌方坦克按 `vx/vy` 每拍移动一次（`frozen = true` 时静止），`delay` 拍后才开火；
 *   · 命中用引擎 `aabb`（严格不等号）。
 *
 * **不建模**（属于策略/世界状态门，调用方自行判断）：
 *   · 目标 `spawnTimer > 0` 无敌、护盾、阵营过滤、`alive`；
 *   · 子弹互撞 `bulletHitsBullet`、多目标/友军；
 *   · 敌人撞墙/转向（由 `leadProbability` 的换向概率在策略层表达）。
 *
 * 返回值走调用方给的 `out` 对象，核心本身不分配数组/对象/闭包；纯查询快捷函数
 * （`predictHitTick*`）使用模块级 scratch 输出对象（同步覆写、不跨调用读取，不是玩法状态）。
 */
import { BULLET, CELL, FIELD, GRID } from '../../../constants'
import type { Direction } from '../../../constants'
import type { World } from '../../../game/World'
import type { Tank } from '../../../types'
import { DIR_DX, DIR_DY, dirIdx } from '../../../utils/direction'
import { spawnBulletSpeedPxPerTick } from '../../../config/speed'
import { AIM_HORIZON_TICKS } from '../contracts/tuning'
import { shotTerrainMask } from '../../../utils/grid-search'

type ShotBlockKind = 'none' | 'oob' | 'steel' | 'base' | 'brick'

/** 单条弹道（frozen 或 live）的追踪结果。调用方预分配，核心覆写。 */
interface ShotTrace {
  /** 首次命中拍（整数 >= 1）；-1 = 未命中。 */
  hitTick: number
  /** 首次被地形/越界挡住的类型；'none' = 没被挡住（命中或飞完视界）。 */
  blockKind: ShotBlockKind
  blockTick: number
  blockCol: number
  blockRow: number
}

/** 冻结解 + 匀速解的结构化结果（不含开火/站位策略阈值）。 */
interface ShotEvaluation {
  frozenTick: number
  liveTick: number
  outcome: 'miss' | 'blocked' | 'frozenHit' | 'liveHit'
  blockKind: ShotBlockKind
  blockTick: number
  blockCol: number
  blockRow: number
}

export function createShotTrace(): ShotTrace {
  return { hitTick: -1, blockKind: 'none', blockTick: -1, blockCol: -1, blockRow: -1 }
}

export function createShotEvaluation(): ShotEvaluation {
  return {
    frozenTick: -1,
    liveTick: -1,
    outcome: 'miss',
    blockKind: 'none',
    blockTick: -1,
    blockCol: -1,
    blockRow: -1,
  }
}

// ---- 出生点（与 SimulationCombat.tryFire 逐字一致）-----------------------------

/** 弹丸左上角 x：`tank.x + tank.w / 2 - BULLET / 2 + dir.x * (tank.w / 2)`。 */
export function shotSpawnAtX(x: number, w: number, dir: Direction): number {
  return x + w / 2 - BULLET / 2 + DIR_DX[dirIdx(dir)]! * (w / 2)
}

/** 弹丸左上角 y：`tank.y + tank.h / 2 - BULLET / 2 + dir.y * (tank.h / 2)`。 */
export function shotSpawnAtY(y: number, h: number, dir: Direction): number {
  return y + h / 2 - BULLET / 2 + DIR_DY[dirIdx(dir)]! * (h / 2)
}

/**
 * 炮口矩形覆盖格打包键（用于 laneAhead 等只关心格带、不关心亚像素的缓存）。
 * 打包 (sc0,sc1,sr0,sr1) 各 +4 偏移占 5 bit；解码见 laneAhead。公式仍只在本文件定义。
 */
export function shotBandKey(
  x: number,
  y: number,
  w: number,
  h: number,
  dx: number,
  dy: number,
): number {
  const sx = x + w / 2 - BULLET / 2 + dx * (w / 2)
  const sy = y + h / 2 - BULLET / 2 + dy * (h / 2)
  const sc0 = Math.floor(sx / CELL) + 4
  const sc1 = Math.floor((sx + BULLET - 1) / CELL) + 4
  const sr0 = Math.floor(sy / CELL) + 4
  const sr1 = Math.floor((sy + BULLET - 1) / CELL) + 4
  return ((sc0 * 32 + sc1) * 32 + sr0) * 32 + sr1
}

/** 同出生点公式，但直接接收方向分量 dx/dy（调用方已解出方向时免重复查表）。 */
export function shotSpawnXAtDir(x: number, w: number, dx: number): number {
  return x + w / 2 - BULLET / 2 + dx * (w / 2)
}

export function shotSpawnYAtDir(y: number, h: number, dy: number): number {
  return y + h / 2 - BULLET / 2 + dy * (h / 2)
}

export function shotSpawnX(tank: { x: number; w: number }, dir: Direction): number {
  return shotSpawnAtX(tank.x, tank.w, dir)
}

export function shotSpawnY(tank: { y: number; h: number }, dir: Direction): number {
  return shotSpawnAtY(tank.y, tank.h, dir)
}

/** 兼容旧调用方的对象返回（非热路径用；热路径用 `shotSpawnX/Y`）。 */
export function shotSpawn(
  tank: { x: number; y: number; w: number; h: number },
  dir: Direction,
): { x: number; y: number } {
  return { x: shotSpawnX(tank, dir), y: shotSpawnY(tank, dir) }
}

/** 旧名 `muzzleOf` 的唯一定义（左上角口径，已与引擎公式统一）。 */
export function muzzleOf(player: Tank, dir: Direction): { x: number; y: number } {
  return shotSpawn(player, dir)
}

/**
 * 引擎本拍下一发玩家子弹的**精确速度**（`tryFire` 同源：`bulletSeq` 当前值 + 当前 `frame`）。
 * 只在「本拍就开火」的决策里使用；跨拍/站位预测请用 `tank.bulletSpeed`（无抖动的基速）。
 */
export function nextShotSpeed(world: World, shooter: Tank): number {
  return spawnBulletSpeedPxPerTick(
    shooter.kind,
    shooter.level ?? 0,
    world.bulletSeq,
    world.frame,
    world.rules.bulletSpeedCps,
    world.rules.playerBulletSpeedPerStarCps,
  )
}

// ---- 纯查询（模块级 scratch 输出对象，同步覆写，无玩法状态）--------------------

/** 只需要「命中拍」时的快捷函数（无分配；-1 = 未命中）。 */
export function predictHitTick(
  world: World,
  shooter: { x: number; y: number; w: number; h: number },
  bv: number,
  enemy: Tank,
  dir: Direction,
  frozen: boolean,
  delay = 0,
  vxOverride?: number,
  vyOverride?: number,
): number {
  return predictHitCore(
    world,
    shooter.x,
    shooter.y,
    shooter.w,
    shooter.h,
    bv,
    enemy,
    dir,
    frozen,
    delay,
    vxOverride,
    vyOverride,
  )
}

/** 同上，但直接给假想坦克左上角与宽高（站位候选格/幽灵车）。 */
export function predictHitTickAt(
  world: World,
  tx: number,
  ty: number,
  tw: number,
  th: number,
  bv: number,
  enemy: Tank,
  dir: Direction,
  frozen: boolean,
  delay = 0,
  vxOverride?: number,
  vyOverride?: number,
): number {
  return predictHitCore(
    world,
    tx,
    ty,
    tw,
    th,
    bv,
    enemy,
    dir,
    frozen,
    delay,
    vxOverride,
    vyOverride,
  )
}

const scratchEvalFrozen: ShotTrace = createShotTrace()
const scratchEvalLive: ShotTrace = createShotTrace()

/**
 * 结构化查询：冻结解 + 匀速解。只填物理结果，不做任何开火/站位决策。
 * 结果里 `outcome`：优先 frozenHit，其次 liveHit，否则 live 轨迹被挡 = blocked，其余 = miss。
 */
export function evaluateShot(
  world: World,
  shooter: { x: number; y: number; w: number; h: number },
  bv: number,
  enemy: Tank,
  dir: Direction,
  out: ShotEvaluation,
  opts?: { delay?: number; vx?: number; vy?: number; frozenOnly?: boolean },
): void {
  const delay = opts?.delay ?? 0
  const vx = opts?.vx
  const vy = opts?.vy
  predictShot(world, shooter, bv, enemy, dir, true, scratchEvalFrozen, delay, vx, vy)
  if (opts?.frozenOnly) {
    scratchEvalLive.hitTick = -1
    scratchEvalLive.blockKind = 'none'
    scratchEvalLive.blockTick = -1
    scratchEvalLive.blockCol = -1
    scratchEvalLive.blockRow = -1
  } else {
    predictShot(world, shooter, bv, enemy, dir, false, scratchEvalLive, delay, vx, vy)
  }
  out.frozenTick = scratchEvalFrozen.hitTick
  out.liveTick = scratchEvalLive.hitTick
  if (out.frozenTick >= 0) out.outcome = 'frozenHit'
  else if (out.liveTick >= 0) out.outcome = 'liveHit'
  else if (scratchEvalLive.blockKind !== 'none') out.outcome = 'blocked'
  else out.outcome = 'miss'
  const blocks = scratchEvalLive.blockKind !== 'none' ? scratchEvalLive : scratchEvalFrozen
  out.blockKind = blocks.blockKind
  out.blockTick = blocks.blockTick
  out.blockCol = blocks.blockCol
  out.blockRow = blocks.blockRow
}

// ---- 在途玩家子弹拆砖时刻（同口径：每拍按弹丸矩形覆盖格扫）--------------------

/**
 * 在途玩家子弹将在第几拍打碎 `(col,row)` 的砖（-1 = 现有子弹清不掉）。
 * 用与主循环相同的弹丸矩形覆盖格口径；只看 `isPlayer && alive` 的子弹。
 */
function brickClearTick(world: World, col: number, row: number): number {
  const bullets = world.bullets
  if (bullets.length === 0) return -1
  const grid = world.tileMap.grid
  let best = -1
  for (let bi = 0; bi < bullets.length; bi++) {
    const b = bullets[bi]!
    if (!b.isPlayer || !b.alive) continue
    const bdi = dirIdx(b.dir)
    const bdx = DIR_DX[bdi]!
    const bdy = DIR_DY[bdi]!
    let x = b.x
    let y = b.y
    for (let k = 1; k <= AIM_HORIZON_TICKS; k++) {
      x += bdx * b.speed
      y += bdy * b.speed
      if (x < 0 || x > FIELD || y < 0 || y > FIELD) break
      const c0 = Math.floor(x / CELL)
      const r0 = Math.floor(y / CELL)
      const c1 = Math.floor((x + b.w - 1) / CELL)
      const r1 = Math.floor((y + b.h - 1) / CELL)
      let covers = false
      let stopped = false
      for (let rr = r0; rr <= r1; rr++) {
        for (let cc = c0; cc <= c1; cc++) {
          if (rr < 0 || rr >= GRID || cc < 0 || cc >= GRID) {
            stopped = true
            continue
          }
          if (rr === row && cc === col) covers = true
          const tile = grid[rr]![cc]!
          // 引擎在同一拍把弹带覆盖的所有砖都拆掉，然后才停弹（钢/基地/砖都让子弹停）。
          if (tile === 'brick' || tile === 'steel' || tile === 'base') stopped = true
        }
      }
      if (covers) {
        if (best < 0 || k < best) best = k
        break
      }
      if (stopped) break
    }
  }
  return best
}

/**
 * 弹道解析否证（与 `predictHitCore` 内联式逐字同口径）：返回 false ⇒ 不可能命中（可免去模拟）。
 * 参数为炮口出生点 `(sx,sy)` 与敌车起始矩形/速度（frozen 时 evx/evy=0）。
 */
export function shotReachPossible(
  sx: number,
  sy: number,
  dir: Direction,
  ex0: number,
  ey0: number,
  evx: number,
  evy: number,
  ew: number,
  eh: number,
): boolean {
  const di = dirIdx(dir)
  const dx = DIR_DX[di]!
  const dy = DIR_DY[di]!
  const aimTicks = AIM_HORIZON_TICKS
  if (dx === 0) {
    const exA = ex0 + evx * aimTicks
    const eMin = ex0 < exA ? ex0 : exA
    const eMax = (ex0 > exA ? ex0 : exA) + ew
    if (sx + BULLET <= eMin || sx >= eMax) return false
    const bMin = dy < 0 ? 0 : sy
    const bMax = dy < 0 ? sy + BULLET : FIELD
    const eyA = ey0 + evy * aimTicks
    const eLo = ey0 < eyA ? ey0 : eyA
    const eHi = (ey0 > eyA ? ey0 : eyA) + eh
    if (bMax <= eLo || bMin >= eHi) return false
  } else {
    const eyA = ey0 + evy * aimTicks
    const eMin = ey0 < eyA ? ey0 : eyA
    const eMax = (ey0 > eyA ? ey0 : eyA) + eh
    if (sy + BULLET <= eMin || sy >= eMax) return false
    const bMin = dx < 0 ? 0 : sx
    const bMax = dx < 0 ? sx + BULLET : FIELD
    const exA = ex0 + evx * aimTicks
    const eLo = ex0 < exA ? ex0 : exA
    const eHi = (ex0 > exA ? ex0 : exA) + ew
    if (bMax <= eLo || bMin >= eHi) return false
  }
  return true
}

/**
 * 仅返回命中拍（-1 = 未命中）的热路径实现：与 `predictShotAt` 同一物理口径，
 * 但不维护 blockKind/blockCol/blockRow 输出（全仓 ~95% 的调用只读 hitTick）。
 * 地形挡弹判定任一格阻挡即直接 -1；沿轴已越过敌人可达区时提前返回 -1。
 */
function predictHitCore(
  world: World,
  tx: number,
  ty: number,
  tw: number,
  th: number,
  bv: number,
  enemy: Tank,
  dir: Direction,
  frozen: boolean,
  delay: number,
  vxOverride: number | undefined,
  vyOverride: number | undefined,
): number {
  if (!(bv > 0)) return -1
  const di = dirIdx(dir)
  const dx = DIR_DX[di]!
  const dy = DIR_DY[di]!
  const sx = tx + tw / 2 - BULLET / 2 + dx * (tw / 2)
  const sy = ty + th / 2 - BULLET / 2 + dy * (th / 2)
  const enemyVx = vxOverride ?? enemy.vx
  const enemyVy = vyOverride ?? enemy.vy
  const ex0 = enemy.x + enemyVx * delay
  const ey0 = enemy.y + enemyVy * delay
  const evx = frozen ? 0 : enemyVx
  const evy = frozen ? 0 : enemyVy
  const ew = enemy.w
  const eh = enemy.h
  const aimTicks = AIM_HORIZON_TICKS
  const exA = ex0 + evx * aimTicks
  const exLo = ex0 < exA ? ex0 : exA
  const exHi = (ex0 > exA ? ex0 : exA) + ew
  const eyA = ey0 + evy * aimTicks
  const eyLo = ey0 < eyA ? ey0 : eyA
  const eyHi = (ey0 > eyA ? ey0 : eyA) + eh
  if (dx === 0) {
    if (sx + BULLET <= exLo || sx >= exHi) return -1
    const bMin = dy < 0 ? 0 : sy
    const bMax = dy < 0 ? sy + BULLET : FIELD
    if (bMax <= eyLo || bMin >= eyHi) return -1
  } else {
    if (sy + BULLET <= eyLo || sy >= eyHi) return -1
    const bMin = dx < 0 ? 0 : sx
    const bMax = dx < 0 ? sx + BULLET : FIELD
    if (bMax <= exLo || bMin >= exHi) return -1
  }
  const mask = shotTerrainMask(world.tileMap)
  const stepX = dx * bv
  const stepY = dy * bv
  let x = sx
  let y = sy
  // 单轴弹道：垂直于飞行轴的坐标恒定 ⇒ 该轴格边界提到循环外（与逐拍重算逐位等价）。
  const fixedC0 = dx === 0 ? (sx / CELL) | 0 : 0
  const fixedC1 = dx === 0 ? ((sx + BULLET - 1) / CELL) | 0 : 0
  const fixedR0 = dy === 0 ? (sy / CELL) | 0 : 0
  const fixedR1 = dy === 0 ? ((sy + BULLET - 1) / CELL) | 0 : 0
  // 同一格内的后续拍无需重扫地形（格边界/砖清除拍在本次调用内不变）。
  let scanC0 = -1
  let scanR0 = -1
  let scanC1 = -1
  let scanR1 = -1
  if (evx === 0 && evy === 0) {
    // frozen：目标矩形固定，命中判定免每拍 ex/ey 计算（数值上与原式逐位一致）。
    const exR = ex0 + ew
    const eyB = ey0 + eh
    for (let t = 1; t <= aimTicks; t++) {
      x += stepX
      y += stepY
      if (x < 0 || x > FIELD || y < 0 || y > FIELD) return -1
      if (dx === 0) {
        if (dy < 0 ? y + BULLET <= eyLo : y >= eyHi) return -1
      } else if (dx < 0 ? x + BULLET <= exLo : x >= exHi) {
        return -1
      }
      const c0 = dx === 0 ? fixedC0 : (x / CELL) | 0
      const r0 = dy === 0 ? fixedR0 : (y / CELL) | 0
      const c1 = dx === 0 ? fixedC1 : ((x + BULLET - 1) / CELL) | 0
      const r1 = dy === 0 ? fixedR1 : ((y + BULLET - 1) / CELL) | 0
      if (c0 !== scanC0 || r0 !== scanR0 || c1 !== scanC1 || r1 !== scanR1) {
        scanC0 = c0
        scanR0 = r0
        scanC1 = c1
        scanR1 = r1
        for (let rr = r0; rr <= r1; rr++) {
          if (rr < 0 || rr >= GRID) return -1
          const base = rr * GRID
          for (let cc = c0; cc <= c1; cc++) {
            if (cc < 0 || cc >= GRID) return -1
            const k = mask[base + cc]!
            if (k >= 2) return -1
            if (k === 1) {
              const at = brickClearTick(world, cc, rr)
              if (at < 0 || t < at) return -1
            }
          }
        }
      }
      if (x < exR && x + BULLET > ex0 && y < eyB && y + BULLET > ey0) return t
    }
    return -1
  }
  for (let t = 1; t <= aimTicks; t++) {
    x += stepX
    y += stepY
    if (x < 0 || x > FIELD || y < 0 || y > FIELD) return -1
    if (dx === 0) {
      if (dy < 0 ? y + BULLET <= eyLo : y >= eyHi) return -1
    } else if (dx < 0 ? x + BULLET <= exLo : x >= exHi) {
      return -1
    }
    const c0 = dx === 0 ? fixedC0 : (x / CELL) | 0
    const r0 = dy === 0 ? fixedR0 : (y / CELL) | 0
    const c1 = dx === 0 ? fixedC1 : ((x + BULLET - 1) / CELL) | 0
    const r1 = dy === 0 ? fixedR1 : ((y + BULLET - 1) / CELL) | 0
    if (c0 !== scanC0 || r0 !== scanR0 || c1 !== scanC1 || r1 !== scanR1) {
      scanC0 = c0
      scanR0 = r0
      scanC1 = c1
      scanR1 = r1
      for (let rr = r0; rr <= r1; rr++) {
        if (rr < 0 || rr >= GRID) return -1
        const base = rr * GRID
        for (let cc = c0; cc <= c1; cc++) {
          if (cc < 0 || cc >= GRID) return -1
          const k = mask[base + cc]!
          if (k >= 2) return -1
          if (k === 1) {
            const at = brickClearTick(world, cc, rr)
            if (at < 0 || t < at) return -1
          }
        }
      }
    }
    const ex = ex0 + evx * t
    const ey = ey0 + evy * t
    if (x < ex + ew && x + BULLET > ex && y < ey + eh && y + BULLET > ey) return t
  }
  return -1
}

// ---- 核心：单条弹道逐拍模拟 ---------------------------------------------------

/**
 * 从假想坦克 `(tx,ty,tw,th)` 的真实炮口发射，逐拍模拟弹道并写入 `out`。
 * `frozen=true` 把敌人当静止；`delay` 拍后才开火（敌人先按速度走 `delay` 拍）。
 * `vxOverride/vyOverride` 可覆盖敌人速度（g87「朝向×速度」兜底）。
 */
export function predictShotAt(
  world: World,
  tx: number,
  ty: number,
  tw: number,
  th: number,
  bv: number,
  enemy: Tank,
  dir: Direction,
  frozen: boolean,
  out: ShotTrace,
  delay = 0,
  vxOverride?: number,
  vyOverride?: number,
): void {
  out.hitTick = -1
  out.blockKind = 'none'
  out.blockTick = -1
  out.blockCol = -1
  out.blockRow = -1
  if (!(bv > 0)) return

  const di = dirIdx(dir)
  const dx = DIR_DX[di]!
  const dy = DIR_DY[di]!
  const sx = tx + tw / 2 - BULLET / 2 + dx * (tw / 2)
  const sy = ty + th / 2 - BULLET / 2 + dy * (th / 2)
  const enemyVx = vxOverride ?? enemy.vx
  const enemyVy = vyOverride ?? enemy.vy
  const ex0 = enemy.x + enemyVx * delay
  const ey0 = enemy.y + enemyVy * delay
  const evx = frozen ? 0 : enemyVx
  const evy = frozen ? 0 : enemyVy

  const ew = enemy.w
  const eh = enemy.h
  const aimTicks = AIM_HORIZON_TICKS
  // 解析否证（与引擎几何保持保守）：横向/纵向跨度在视界内不相交 ⇒ 不可能命中。
  if (dx === 0) {
    const pMin = sx
    const pMax = sx + BULLET
    const exA = ex0 + evx * aimTicks
    const eMin = ex0 < exA ? ex0 : exA
    const eMax = (ex0 > exA ? ex0 : exA) + ew
    if (pMax <= eMin || pMin >= eMax) return
    const bMin = dy < 0 ? 0 : sy
    const bMax = dy < 0 ? sy + BULLET : FIELD
    const eyA = ey0 + evy * aimTicks
    const eLo = ey0 < eyA ? ey0 : eyA
    const eHi = (ey0 > eyA ? ey0 : eyA) + eh
    if (bMax <= eLo || bMin >= eHi) return
  } else {
    const pMin = sy
    const pMax = sy + BULLET
    const eyA = ey0 + evy * aimTicks
    const eMin = ey0 < eyA ? ey0 : eyA
    const eMax = (ey0 > eyA ? ey0 : eyA) + eh
    if (pMax <= eMin || pMin >= eMax) return
    const bMin = dx < 0 ? 0 : sx
    const bMax = dx < 0 ? sx + BULLET : FIELD
    const exA = ex0 + evx * aimTicks
    const eLo = ex0 < exA ? ex0 : exA
    const eHi = (ex0 > exA ? ex0 : exA) + ew
    if (bMax <= eLo || bMin >= eHi) return
  }

  const mask = shotTerrainMask(world.tileMap)
  let x = sx
  let y = sy
  for (let t = 1; t <= aimTicks; t++) {
    x += dx * bv
    y += dy * bv
    // 1) 越界（引擎 updateBullets：bullet.x < 0 || bullet.x > FIELD ...）
    if (x < 0 || x > FIELD || y < 0 || y > FIELD) {
      out.blockKind = 'oob'
      out.blockTick = t
      return
    }
    // 2) 地形（引擎 bulletHitsTerrain：按弹丸矩形覆盖格）
    // x,y ∈ [0,FIELD] ⇒ |0 与 Math.floor(x/CELL) 同值。
    const c0 = (x / CELL) | 0
    const r0 = (y / CELL) | 0
    const c1 = ((x + BULLET - 1) / CELL) | 0
    const r1 = ((y + BULLET - 1) / CELL) | 0
    let hardKind: ShotBlockKind = 'none'
    let hardCol = -1
    let hardRow = -1
    let brickKind = false
    let brickCol = -1
    let brickRow = -1
    for (let rr = r0; rr <= r1; rr++) {
      if (rr < 0 || rr >= GRID) {
        if (hardKind === 'none') {
          hardKind = 'oob'
          hardCol = c0
          hardRow = rr
        }
        continue
      }
      const base = rr * GRID
      for (let cc = c0; cc <= c1; cc++) {
        if (cc < 0 || cc >= GRID) {
          if (hardKind === 'none') {
            hardKind = 'oob'
            hardCol = cc
            hardRow = rr
          }
          continue
        }
        const k = mask[base + cc]!
        if (k === 2 || k === 3) {
          if (hardKind === 'none') {
            hardKind = k === 2 ? 'steel' : 'base'
            hardCol = cc
            hardRow = rr
          }
        } else if (k === 1) {
          const at = brickClearTick(world, cc, rr)
          if (at < 0 || t < at) {
            if (!brickKind) {
              brickKind = true
              brickCol = cc
              brickRow = rr
            }
          }
        }
        // 水/空/其它不挡弹。
      }
    }
    if (hardKind !== 'none') {
      out.blockKind = hardKind
      out.blockTick = t
      out.blockCol = hardCol
      out.blockRow = hardRow
      return
    }
    if (brickKind) {
      out.blockKind = 'brick'
      out.blockTick = t
      out.blockCol = brickCol
      out.blockRow = brickRow
      return
    }
    // 3) 坦克命中（引擎 bulletHitsTank：aabb，先地形后坦克）
    const ex = ex0 + evx * t
    const ey = ey0 + evy * t
    if (x < ex + ew && x + BULLET > ex && y < ey + eh && y + BULLET > ey) {
      out.hitTick = t
      return
    }
  }
}

/** 同 `predictShotAt`，但直接给一辆坦克（真实或幽灵）。 */
export function predictShot(
  world: World,
  shooter: { x: number; y: number; w: number; h: number },
  bv: number,
  enemy: Tank,
  dir: Direction,
  frozen: boolean,
  out: ShotTrace,
  delay = 0,
  vxOverride?: number,
  vyOverride?: number,
): void {
  predictShotAt(
    world,
    shooter.x,
    shooter.y,
    shooter.w,
    shooter.h,
    bv,
    enemy,
    dir,
    frozen,
    out,
    delay,
    vxOverride,
    vyOverride,
  )
}
