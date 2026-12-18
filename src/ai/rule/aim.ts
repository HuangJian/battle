/**
 * aim.ts — 开火几何：弹道拦截模拟、命中面评分、HUNT 站位候选、开火冷却判定。
 *
 * 全部是纯函数（只读 `world.tileMap` / `world.frame` 与坦克矩形），不做决策、不改状态；
 * 「该不该开火」「站定还是接近」仍由 controller 裁决。
 */
import { BASE_POS, BULLET, CELL, TICK_MS } from '../../constants'
import type { Direction } from '../../constants'
import type { World } from '../../game/World'
import type { TileMap } from '../../game/TileMap'
import type { Tank } from '../../types'
import type { Cell } from '../../utils/pathfind'
import { isPassable } from '../../utils/grid-search'
import { DIR_VECTORS } from '../../utils/direction'
import {
  AIM_DIRS,
  AIM_HORIZON_TICKS,
  AIM_PREDICT_MAX_TICKS,
  AIM_SUBSTEPS,
  FROZEN_SAFE_PX,
  LEAD_MIN_PROB,
  OPPOSITE,
} from './tuning'
import { tankCell } from './grid'
import { leadProbability } from './lead'
import { inEnemyLane, THREAT_STEP_LANE_CELLS } from './threat'
import { ETA_MAX_TICKS } from './tuning'
import { baseInLine } from './grid'

/** g93 转弯炮口门只对贴脸解生效（车体中心解 ≤ 此拍数；全距离门实测 −41 胜）。 */
export const TURN_MUZZLE_GATE_TICKS = 8

/** HUNT 站位「被敌方枪口射线覆盖」的罚分（A/B，见 `huntSafeStance`）。 */
export const STANCE_THREAT_PENALTY = 30

/**
 * 封路站位的基础加分（`baseSeal`，2026-12-11）：基地裸奔时，「站到敌车→基地的弹道上」
 * 应该压过「绕到敌人背后打」（face=3 只有 +300），因为基地被打穿是终局。
 * 候选格本身的距离惩罚照常参与评分，所以近的封路格优先。
 */
export const SEAL_STANCE_BONUS = 420

/**
 * 从 (px,py) 以弹速 bv 朝 dir 发射，敌人按当前 vx/vy 匀速外推；返回命中时刻（tick），
 * 无解/先撞墙 = -1。子步长 0.5 tick，避免高速子弹穿透 2×2 敌身。
 *
 * `frozen = true` 把敌人当静止目标（只验证「这一枪当下是否打得到」），用于区分
 * 「当面必中」与「靠预测才中」——后者受敌人转向/撞墙影响极大。
 */
export function interceptTickAt(
  world: World,
  px: number,
  py: number,
  bv: number,
  enemy: Tank,
  dir: Direction,
  frozen = false,
  delay = 0,
  /**
   * A/B `aimBox`（缺省 false）：命中判定按**弹丸矩形**（4px）与敌车矩形相交，而不是
   * 「弹丸中心点落进敌车矩形」。引擎 `bulletHitsTank` 是 AABB（子弹 4×4 vs 车身 32×32），
   * 点判定会把「擦着车身 1–2px」的真解系统性判成无解（人类 80% 瞄准命中率里就有这种擦边枪）。
   * 只放宽命中框、**不动出生点与地形口径** —— 整条链路换引擎口径（`muzzleAim`）实测全档为负。
   */
  box = false,
  /** 可选的敌车速度覆盖（默认用 `enemy.vx/vy`；g87 门用朝向×速度兜底）。 */
  vxOverride?: number,
  vyOverride?: number,
): number {
  if (!(bv > 0)) return -1
  const dvx = dir === 'left' ? -1 : dir === 'right' ? 1 : 0
  const dvy = dir === 'up' ? -1 : dir === 'down' ? 1 : 0
  const enemyVx = vxOverride ?? enemy.vx
  const enemyVy = vyOverride ?? enemy.vy
  // delay：敌人先按当前速度走 delay 拍，再作为「开火时刻」的起始位置。
  // 横穿时机模型用它在不推进 World 的情况下验证「等到第 d 拍再打」是否真有解。
  const ex0 = enemy.x + enemyVx * delay
  const ey0 = enemy.y + enemyVy * delay
  const evx = frozen ? 0 : enemyVx
  const evy = frozen ? 0 : enemyVy
  // 横向否证（纯解析，结果逐字节不变）：弹丸沿单轴飞行 ⇒ 横向坐标**恒定**。
  // 命中要求那一拍的横向坐标落进敌车横向跨度；敌车跨度随时间线性移动，其在
  // [0, AIM_HORIZON_TICKS] 上的可达区间可解析算出 —— 落在这个区间之外必无解，
  // 直接返回 -1，省掉整条 240 步扫描（实测大多数候选方向属于此类）。
  if (dvx === 0) {
    const eLo = Math.min(ex0, ex0 + evx * AIM_HORIZON_TICKS)
    const eHi = Math.max(ex0, ex0 + evx * AIM_HORIZON_TICKS)
    if (box) {
      const half = BULLET / 2
      if (px < eLo - half || px > eHi + half + enemy.w) return -1
    } else if (px < eLo || px > eHi + enemy.w) return -1
  } else {
    const eLo = Math.min(ey0, ey0 + evy * AIM_HORIZON_TICKS)
    const eHi = Math.max(ey0, ey0 + evy * AIM_HORIZON_TICKS)
    if (box) {
      const half = BULLET / 2
      if (py < eLo - half || py > eHi + half + enemy.h) return -1
    } else if (py < eLo || py > eHi + enemy.h) return -1
  }
  // 沿轴否证（同一套解析，结果不变）：弹丸在地图内能走到的区间 × 敌车沿轴跨度，
  // 若两个区间不相交，任何一拍都不可能命中。tMax 取「视界」与「出界拍」的较小者。
  if (dvx === 0) {
    const tMax =
      dvy < 0
        ? Math.min(AIM_HORIZON_TICKS, py / bv)
        : Math.min(AIM_HORIZON_TICKS, (26 * CELL - py) / bv)
    if (tMax <= 0) return -1
    const bLo = dvy < 0 ? py - bv * tMax : py
    const bHi = dvy < 0 ? py : py + bv * tMax
    const eLo = Math.min(ey0, ey0 + evy * tMax)
    const eHi = Math.max(ey0, ey0 + evy * tMax)
    if (box) {
      const half = BULLET / 2
      if (bLo - half > eHi + enemy.h || bHi + half < eLo) return -1
    } else if (bLo > eHi + enemy.h || bHi < eLo) return -1
  } else {
    const tMax =
      dvx < 0
        ? Math.min(AIM_HORIZON_TICKS, px / bv)
        : Math.min(AIM_HORIZON_TICKS, (26 * CELL - px) / bv)
    if (tMax <= 0) return -1
    const bLo = dvx < 0 ? px - bv * tMax : px
    const bHi = dvx < 0 ? px : px + bv * tMax
    const eLo = Math.min(ex0, ex0 + evx * tMax)
    const eHi = Math.max(ex0, ex0 + evx * tMax)
    if (box) {
      const half = BULLET / 2
      if (bLo - half > eHi + enemy.w || bHi + half < eLo) return -1
    } else if (bLo > eHi + enemy.w || bHi < eLo) return -1
  }
  const grid = world.tileMap.grid
  const bullets = world.bullets
  // 在途玩家子弹的「拆砖时刻」（原 `clearAt` 内联，去掉逐调用的 `.filter()` 数组分配）：
  // 这些砖会在未来某一拍被清掉，火线随之打开。只读 world.bullets，不模拟 AI。
  const clearAt = (col: number, row: number): number => {
    let best = -1
    for (let bi = 0; bi < bullets.length; bi++) {
      const b = bullets[bi]!
      if (!b.isPlayer || !b.alive) continue
      const vx = b.dir === 'left' ? -1 : b.dir === 'right' ? 1 : 0
      const vy = b.dir === 'up' ? -1 : b.dir === 'down' ? 1 : 0
      let x = b.x
      let y = b.y
      for (let k = 1; k <= AIM_HORIZON_TICKS; k++) {
        x += vx * b.speed
        y += vy * b.speed
        if (x < 0 || x >= 26 * CELL || y < 0 || y >= 26 * CELL) break
        const tile = grid[Math.floor(y / CELL)]![Math.floor(x / CELL)]!
        if (tile === 'brick') {
          if (
            Math.floor(x / CELL) === col &&
            Math.floor(y / CELL) === row &&
            (best < 0 || k < best)
          )
            best = k
          break
        }
        if (tile !== 'empty') break
      }
    }
    return best
  }
  const dt = 1 / AIM_SUBSTEPS
  let x = px
  let y = py
  for (let k = 1; k <= AIM_HORIZON_TICKS * AIM_SUBSTEPS; k++) {
    const t = k * dt
    x += dvx * bv * dt
    y += dvy * bv * dt
    const ex = ex0 + evx * t
    const ey = ey0 + evy * t
    if (x < 0 || x >= 26 * CELL || y < 0 || y >= 26 * CELL) return -1
    // ⚠ 顺序必须与引擎一致：`updateBullets` 先 `bulletHitsTerrain` 再 `bulletHitsTank`。
    // 旧版先判坦克命中 ⇒ 「6px 弹带擦到敌车下沿 3px、但同一拍弹带压在下一行墙/砖上」会被
    // 判成有解；实际子弹先被地形吃掉（x202 末 300 拍 g46：玩家 y=16 朝左、敌车在行 0–1、
    // 弹带 y=29–35 压到行 2 的墙，177 发只中 2 发、9432 拍超时）。
    // ⚠ 弹丸是 **4px 的矩形**（`SimulationCombat.tryFire` 从炮口出生），不是一条格心射线：
    // 它常跨在两格边界上（muzzle x = 坦克中心 − 2 = 16k+14 ⇒ 覆盖 [14,18)）。只查 `floor(x/CELL)`
    // 那一格会把「相邻那格是钢/砖」判成通路 —— 实测 g68-t3852：执行器对着钢墙连打 19 发、
    // 命中 0、原地站满 900 拍（人类同一段 6 发 6 中）。这里按弹丸矩形覆盖的格判定。
    const c0 = Math.floor((x - BULLET / 2) / CELL)
    const c1 = Math.floor((x + BULLET / 2 - 0.001) / CELL)
    const r0 = Math.floor((y - BULLET / 2) / CELL)
    const r1 = Math.floor((y + BULLET / 2 - 0.001) / CELL)
    let blockedAt = -1
    for (let rr = r0; rr <= r1; rr++) {
      for (let cc = c0; cc <= c1; cc++) {
        if (rr < 0 || rr >= 26 || cc < 0 || cc >= 26) return -1
        const tile = grid[rr]![cc]!
        // ⚠ 只有 brick/steel/base 挡子弹（引擎 `TileMap.blocksBullet`）；**水不挡弹**。
        // 旧版把 water 也算挡弹，系统性高估「无解」——`hunt1-g58-t854` 人类在 col 2 朝上打
        // 15 格外的目标，执行器判 -1，实际是子弹矩形（中心−3，跨 col 2-3）扫到 col 3 的水。
        if (tile === 'steel' || tile === 'base') return -1
        if (tile === 'brick') {
          const at = clearAt(cc, rr)
          // 任一格砖还在飞来的子弹清掉之前就撞上 ⇒ 这一枪不成立。
          if (at < 0 || t < at) return -1
          if (blockedAt < 0 || at < blockedAt) blockedAt = at
        }
      }
    }
    void blockedAt
    // 地形带通过之后才轮到坦克命中（与引擎的碰撞顺序一致）。
    if (box) {
      const half = BULLET / 2
      if (x + half >= ex && x - half <= ex + enemy.w && y + half >= ey && y - half <= ey + enemy.h)
        return t
    } else if (x >= ex && x <= ex + enemy.w && y >= ey && y <= ey + enemy.h) return t
  }
  return -1
}

/**
 * 引擎口径的弹道拦截（2026-12-12）：与 `SimulationCombat.tryFire` / `bulletHitsTank` /
 * `bulletHitsTerrain` **逐字同口径**，用于修 `interceptTickAt` 的两处系统性偏差：
 *
 * ① 起点：`tryFire` 的弹丸出生点是**左上角** `muzzleOf(player,dir)`（= 中心−BULLET/2+前缘）；
 *    旧 `interceptTickAt` 调用方传的是玩家**中心**，差半个车身。
 * ② 命中：引擎用 `aabb(bullet.x, bullet.y, BULLET, BULLET, tank.x, tank.y, w, h)`（矩形相交，
 *    比"中心点落进敌人矩形"宽 BULLET/2=2px）；旧版是点判定。
 * ③ 地形：引擎按弹丸矩形 `[x, x+BULLET)` 覆盖的格判 brick/steel/base（水不挡弹），旧版按
 *    中心±BULLET/2 —— 对左上角口径会多扫左边一格，同样错。
 *
 * 返回命中时刻（tick），无解 / 先撞墙 = -1。子步长仍 0.5 tick。
 */
export function interceptTickEngine(
  world: World,
  px: number,
  py: number,
  bv: number,
  enemy: Tank,
  dir: Direction,
  frozen = false,
  delay = 0,
): number {
  if (!(bv > 0)) return -1
  const dvx = dir === 'left' ? -1 : dir === 'right' ? 1 : 0
  const dvy = dir === 'up' ? -1 : dir === 'down' ? 1 : 0
  const ex0 = enemy.x + enemy.vx * delay
  const ey0 = enemy.y + enemy.vy * delay
  const evx = frozen ? 0 : enemy.vx
  const evy = frozen ? 0 : enemy.vy
  // 在途玩家子弹的拆砖时刻（与 interceptTickAt 同口径，仍以格为单位）。
  const clears = world.bullets.filter((b) => b.isPlayer && b.alive)
  const clearAt = (col: number, row: number): number => {
    let best = -1
    for (let i = 0; i < clears.length; i++) {
      const b = clears[i]!
      const vx = b.dir === 'left' ? -1 : b.dir === 'right' ? 1 : 0
      const vy = b.dir === 'up' ? -1 : b.dir === 'down' ? 1 : 0
      let x = b.x
      let y = b.y
      for (let k = 1; k <= AIM_HORIZON_TICKS; k++) {
        x += vx * b.speed
        y += vy * b.speed
        if (x < 0 || x >= 26 * CELL || y < 0 || y >= 26 * CELL) break
        const tile = world.tileMap.grid[Math.floor(y / CELL)]![Math.floor(x / CELL)]!
        if (tile === 'brick') {
          if (
            Math.floor(x / CELL) === col &&
            Math.floor(y / CELL) === row &&
            (best < 0 || k < best)
          )
            best = k
          break
        }
        if (tile !== 'empty') break
      }
    }
    return best
  }
  const dt = 1 / AIM_SUBSTEPS
  let x = px // 弹丸左上角，与引擎 tryFire 的 bx/by 一致
  let y = py
  for (let k = 1; k <= AIM_HORIZON_TICKS * AIM_SUBSTEPS; k++) {
    const t = k * dt
    x += dvx * bv * dt
    y += dvy * bv * dt
    const ex = ex0 + evx * t
    const ey = ey0 + evy * t
    // 引擎 `bulletHitsTank` 的 aabb（严格不等号，逐字一致）。
    if (x < ex + enemy.w && x + BULLET > ex && y < ey + enemy.h && y + BULLET > ey) return t
    if (x < 0 || x >= 26 * CELL || y < 0 || y >= 26 * CELL) return -1
    // 引擎 `bulletHitsTerrain`：按弹丸矩形覆盖格，左上角口径。
    const c0 = Math.floor(x / CELL)
    const c1 = Math.floor((x + BULLET - 0.001) / CELL)
    const r0 = Math.floor(y / CELL)
    const r1 = Math.floor((y + BULLET - 0.001) / CELL)
    let blockedAt = -1
    for (let rr = r0; rr <= r1; rr++) {
      for (let cc = c0; cc <= c1; cc++) {
        if (rr < 0 || rr >= 26 || cc < 0 || cc >= 26) return -1
        const tile = world.tileMap.grid[rr]![cc]!
        if (tile === 'steel' || tile === 'base') return -1
        if (tile === 'brick') {
          const at = clearAt(cc, rr)
          if (at < 0 || t < at) return -1
          if (blockedAt < 0 || at < blockedAt) blockedAt = at
        }
      }
    }
    void blockedAt
  }
  return -1
}

/** 命中面：背击 3 > 侧击 2 > 正面错开半格 1 > 正面对齐 0。 */
export function hitFaceScore(player: Tank, enemy: Tank, dir: Direction): number {
  const eDir = enemyFacing(enemy)
  if (dir === eDir) return 3 // 子弹追着敌人背后打
  if (dir === OPPOSITE[eDir]) {
    const pcx = player.x + player.w / 2
    const pcy = player.y + player.h / 2
    const ecx = enemy.x + enemy.w / 2
    const ecy = enemy.y + enemy.h / 2
    const perp = eDir === 'up' || eDir === 'down' ? Math.abs(pcx - ecx) : Math.abs(pcy - ecy)
    return perp >= CELL / 2 ? 1 : 0
  }
  return 2 // 侧击
}

/**
 * 单发命中解（2026-12-10）：把 `tryDirectFire` 的选解口径抽成纯函数，供转向开火 /
 * 顺路开火复用。返回 `null` = 这一方向对这辆敌人没有可打的解。
 *
 * 口径与 `controller.tryDirectFire` 完全一致：
 *   · 「当面命中」（冻结解）只有在敌人位移 ≤ `FROZEN_SAFE_PX` 时才安全 ⇒ prob 1；
 *   · 匀速外推解 ≤ `AIM_PREDICT_MAX_TICKS` ⇒ prob 1，更长用 `leadProbability`（低于
 *     `LEAD_MIN_PROB` 直接判无解）；
 *   · 只有冻结解、没有匀速解 ⇒ 保守 prob 0.3（敌人会走出命中框）。
 */
export function shotSolution(
  world: World,
  px: number,
  py: number,
  bv: number,
  enemy: Tank,
  dir: Direction,
): { tick: number; prob: number; straight: boolean } | null {
  if (!(bv > 0)) return null
  const frozen = interceptTickAt(world, px, py, bv, enemy, dir, true)
  const live = interceptTickAt(world, px, py, bv, enemy, dir, false)
  const speed = Math.hypot(enemy.vx, enemy.vy)
  if (frozen >= 0 && speed * frozen <= FROZEN_SAFE_PX) {
    return { tick: frozen, prob: 1, straight: true }
  }
  if (live >= 0) {
    const prob = live <= AIM_PREDICT_MAX_TICKS ? 1 : leadProbability(world, enemy, live)
    if (live > AIM_PREDICT_MAX_TICKS && prob < LEAD_MIN_PROB) return null
    return { tick: live, prob, straight: false }
  }
  if (frozen >= 0) return { tick: frozen, prob: 0.3, straight: false }
  return null
}

/**
 * 敌人出生无敌还剩几拍（`spawnTimer` 毫秒 → 拍，向上取整；0 = 已落地可被命中）。
 * 引擎每拍顺序是 `updateSpawnTimers → 玩家开火 → updateBullets`，所以第 n 拍命中的子弹
 * 只要 n ≥ 该值，命中时 `spawnTimer` 已 ≤ 0，能造成伤害。
 */
export function spawnInvulnTicks(enemy: Tank): number {
  const ms = enemy.spawnTimer ?? 0
  return ms > 0 ? Math.ceil(ms / TICK_MS) : 0
}

/**
 * 命中时刻 `hitTick`（拍，从当前拍开火算起）是否落在出生无敌结束之后。
 * 子弹在开火当拍就会移动并结算（引擎同拍 updateBullets），所以 hitTick ≤ 1 落在第 1 拍；
 * 第 n 拍命中 ⇔ ceil(hitTick) = n。条件等价于 `hitTick > spawnInvulnTicks(enemy) - 1`。
 */
export function hitAfterSpawnInvuln(enemy: Tank, hitTick: number): boolean {
  const inv = spawnInvulnTicks(enemy)
  if (inv <= 0) return true
  if (!(hitTick >= 0)) return false
  return hitTick > inv - 1
}

/** 敌人当前朝向（优先用实际速度，静止时用 dir）。 */
export function enemyFacing(enemy: Tank): Direction {
  if (enemy.vx > 0.01) return 'right'
  if (enemy.vx < -0.01) return 'left'
  if (enemy.vy > 0.01) return 'down'
  if (enemy.vy < -0.01) return 'up'
  return enemy.dir
}

/** 位移向量 → 主轴方向（零向量返回 'up'，与旧行为一致）。 */
export function vecToDir(dx: number, dy: number): Direction {
  if (dx > 0) return 'right'
  if (dx < 0) return 'left'
  if (dy > 0) return 'down'
  return 'up'
}

/** 玩家这一拍能不能开火（与引擎 fire cooldown 同口径）。 */
export function fireReady(world: World, player: Tank): boolean {
  const iv = player.nextFireInterval ?? 0
  if (!(iv > 0)) return false
  return world.frame * TICK_MS - (player.lastFire ?? -9999) >= iv
}

/**
 * HUNT 站位候选：围绕敌人枚举「背后 / 两侧 / 正面错开 1 格 / 正面对齐」，
 * 用拦截解验证能打中，再按 背击>侧击>正面错开>正面对齐、距离近优先 选一个。
 *
 * 只算候选（不做缓存）：缓存（`stanceCell/stanceTick/...`）住在 controller，因为它决定
 * 「敌人格/朝向没变就复用 10 拍」这条时序规则。找不到任何可打中的站位 ⇒ `cell: null`。
 */
export function pickStance(
  world: World,
  player: Tank,
  enemy: Tank,
  avoidThreat = false,
  near = false,
  seal: readonly Cell[] | null = null,
  flatFace = false,
  /** 命中面权重的「每级分值」（缺省 100）：`face * scale - 曼哈顿距离`。
   * 100 = 绕 100 格换一次背击也值 ⇒ 实际等于「命中面绝对优先」；0 = 只按距离选最近可打格。
   * A/B（2026-12-12）：人类在正列 5–9 格外直接开火，执行器为「背击 +300」绕远路。 */
  faceScale = 100,
  /** 站位候选的距离上限（缺省 5 = 旧行为；0 = 缺省）。 */
  maxDist = 0,
  /** 曼哈顿距离每格的扣分（缺省 1 = 旧行为；「命中面 100 = 100 格」等于忽略路程）。 */
  distWeight = 1,
  /**
   * 「原地守线」候选（`huntHoldCell`）：玩家当前格 + 它值多少分（已换算到同一把尺子，
   * 即「等效用 `face * faceScale` 表达」）。`null` / 0 = 不参与。
   * 为什么要在候选集里加它：目标在 16 格外时，玩家所在格离目标 18 格，永远进不了
   * 「目标周围 5 格」的候选环 ⇒ 执行器只能「跑过去」，而人类是站住等目标走进自己的列。
   */
  hold: { cell: Cell; score: number } | null = null,
  /**
   * 多目标火线覆盖（`huntMultiCover`）：给每个候选格打一个「还能覆盖多少其它威胁敌人」的分。
   * 只允许在**已经能打当前目标**的候选之间择优（stanceScore 先过 interceptTickAt），
   * 所以不会为了覆盖别的车而放弃当前目标。
   */
  coverFn: ((col: number, row: number) => number) | null = null,
  /**
   * 站位可达性（`huntWalkStance`）：候选格距离改用**可走 BFS 步数**（`walkDistField`），
   * 超过 `walkCap` 或不可达的候选加压倒性罚分（软拒绝，全部不可达时退回旧口径）。
   */
  walkStance = false,
  walkCap = 12,
  /**
   * 「拦在敌人和基地之间」加分（A/B `RULE_BLOCK`；0 = 关）：候选格离基地**比敌人更近**时加这么多分。
   * 依据：g104/g158 清场时纯追远车，基地被打穿；用户口径 2026-12-14。
   */
  blockBase = 0,
  /**
   * 安全过滤（2026-12-18，g35 录像）：返回 true 的候选格直接排除（不选作站位）。
   * 由调用方按「炮弹方向/速度会不会打中到位后的玩家」构造；`null` = 不过滤（旧行为）。
   */
  avoidCell: ((col: number, row: number) => boolean) | null = null,
): { cell: Cell | null; face: number } {
  // `near`（A/B，huntNearStance）：放宽到 1..5 —— 限时击杀要「尽快有射线」，
  // 贴脸格同样致命（命中面不差、距离惩罚小）。缺省 3..5 保持旧行为。
  const MIN_DIST = near ? 1 : 3
  const AXIAL_MAX = maxDist > 0 ? Math.max(MIN_DIST, maxDist) : 5
  const LATERAL_MAX = maxDist > 0 ? Math.max(MIN_DIST, maxDist - 1) : 4
  const ec = (enemy.x / CELL) | 0
  const er = (enemy.y / CELL) | 0
  const eDir = enemyFacing(enemy)

  const pc = tankCell(player)
  const walk = walkStance ? walkDistField(world.tileMap, pc, walkCap + 4) : null
  // `flatFace`（基地吃紧时）：把「命中面」权重清零 —— 只按距离选，不绕到背后。
  // 依据：g69-69-t3082 人类在敌车正列 5 格外直接开火（1 发击杀），执行器绕背后，
  // 基地在 61 拍被拆（`tools/sim/human-replay/defend-gap.ts --trace`）。
  const FW = flatFace ? 0 : 1
  const forward = DIR_VECTORS[eDir]
  const fx = forward.dx
  const fy = forward.dy
  const rx = -fy
  const ry = fx
  let bestCol = -1
  let bestRow = -1
  let bestScore = -Infinity
  let bestFace = 0
  // 原地守线：玩家当前格作为一等候选（分数由调用方按「现在能打 / 目标 d 拍后进线」折算）。
  if (hold && hold.score > 0) {
    if (
      isPassable(world.tileMap, hold.cell.col, hold.cell.row, false) &&
      !(avoidCell && avoidCell(hold.cell.col, hold.cell.row))
    ) {
      bestCol = hold.cell.col
      bestRow = hold.cell.row
      bestScore = hold.score
      bestFace = 3
    }
  }

  // 背击 / 正面对齐：沿敌朝向轴，距离 3..5（`near` 时 1..5）。
  for (let dist = MIN_DIST; dist <= AXIAL_MAX; dist++) {
    const back = stanceScore(
      world,
      player,
      enemy,
      ec - fx * dist,
      er - fy * dist,
      eDir,
      3 * FW,
      pc,
      avoidThreat,
      faceScale,
      distWeight,
      coverFn ? coverFn(ec - fx * dist, er - fy * dist) : 0,
      walk,
      walkCap,
      blockBase,
      avoidCell ? avoidCell(ec - fx * dist, er - fy * dist) : false,
    )
    if (back > bestScore) {
      bestScore = back
      bestFace = 3
      bestCol = ec - fx * dist
      bestRow = er - fy * dist
    }
    const front = stanceScore(
      world,
      player,
      enemy,
      ec + fx * dist,
      er + fy * dist,
      OPPOSITE[eDir],
      0,
      pc,
      avoidThreat,
      faceScale,
      distWeight,
      coverFn ? coverFn(ec + fx * dist, er + fy * dist) : 0,
      walk,
      walkCap,
      blockBase,
      avoidCell ? avoidCell(ec + fx * dist, er + fy * dist) : false,
    )
    if (front > bestScore) {
      bestScore = front
      bestFace = 0
      bestCol = ec + fx * dist
      bestRow = er + fy * dist
    }
  }
  // 侧击：垂直轴两侧，距离 3..4（`near` 时 1..4）。
  for (let dist = MIN_DIST; dist <= LATERAL_MAX; dist++) {
    const left = stanceScore(
      world,
      player,
      enemy,
      ec - rx * dist,
      er - ry * dist,
      vecToDir(rx, ry),
      2 * FW,
      pc,
      avoidThreat,
      faceScale,
      distWeight,
      coverFn ? coverFn(ec - rx * dist, er - ry * dist) : 0,
      walk,
      walkCap,
      blockBase,
      avoidCell ? avoidCell(ec - rx * dist, er - ry * dist) : false,
    )
    if (left > bestScore) {
      bestScore = left
      bestFace = 2
      bestCol = ec - rx * dist
      bestRow = er - ry * dist
    }
    const right = stanceScore(
      world,
      player,
      enemy,
      ec + rx * dist,
      er + ry * dist,
      vecToDir(-rx, -ry),
      2 * FW,
      pc,
      avoidThreat,
      faceScale,
      distWeight,
      coverFn ? coverFn(ec + rx * dist, er + ry * dist) : 0,
      walk,
      walkCap,
      blockBase,
      avoidCell ? avoidCell(ec + rx * dist, er + ry * dist) : false,
    )
    if (right > bestScore) {
      bestScore = right
      bestFace = 2
      bestCol = ec + rx * dist
      bestRow = er + ry * dist
    }
  }
  // 正面错开 1 格（半身位），距离 3..4（`near` 时 1..4）。
  for (let dist = MIN_DIST; dist <= LATERAL_MAX; dist++) {
    for (const offset of [-1, 1]) {
      const col = ec + fx * dist + rx * offset
      const row = er + fy * dist + ry * offset
      const s = stanceScore(
        world,
        player,
        enemy,
        col,
        row,
        OPPOSITE[eDir],
        1 * FW,
        pc,
        avoidThreat,
        faceScale,
        distWeight,
        coverFn ? coverFn(col, row) : 0,
        walk,
        walkCap,
        blockBase,
        avoidCell ? avoidCell(col, row) : false,
      )
      if (s > bestScore) {
        bestScore = s
        bestFace = 1
        bestCol = col
        bestRow = row
      }
    }
  }

  // 封路候选（`seal.ts::sealPlate`）：2×2 足迹盖住敌车→基地弹道的格，加分后参与同一轮择优。
  // 只在基地裸奔（中途没有环墙砖）时由调用方给出；基地还能挡一发时不该拿车身去换。
  if (seal && seal.length) {
    const ecx = enemy.x + enemy.w / 2
    const ecy = enemy.y + enemy.h / 2
    for (let i = 0; i < seal.length; i++) {
      const c = seal[i]!
      const dxs = ecx - (c.col * CELL + CELL)
      const dys = ecy - (c.row * CELL + CELL)
      const shotDir: Direction =
        Math.abs(dxs) > Math.abs(dys) ? (dxs > 0 ? 'right' : 'left') : dys > 0 ? 'down' : 'up'
      const s2 = stanceScore(
        world,
        player,
        enemy,
        c.col,
        c.row,
        shotDir,
        0,
        pc,
        avoidThreat,
        undefined,
        undefined,
        coverFn ? coverFn(c.col, c.row) : 0,
        walk,
        walkCap,
        blockBase,
        avoidCell ? avoidCell(c.col, c.row) : false,
      )
      if (s2 === -Infinity) continue
      const boosted = s2 + SEAL_STANCE_BONUS
      if (boosted > bestScore) {
        bestScore = boosted
        bestFace = 0
        bestCol = c.col
        bestRow = c.row
      }
    }
  }

  const cell = bestCol >= 0 ? { col: bestCol, row: bestRow } : null
  return { cell, face: cell ? bestFace : 0 }
}

/**
 * ETA 版站位（2026-12-12，用户口径）：评分 = **最早精确命中拍** `到达 + 弹飞行`，
 * 不再用「命中面 × 100 − 曼哈顿距离」。
 *
 * 为什么换：旧评分里一次背击值 100 格路程，执行器会为背击穿越半张地图
 * （`hunt1-g58-t854`：人类原地不动 120 拍、等目标走进自己的列；执行器走 31 格）。
 * ETA 把「走过去要几拍」与「到了之后几拍能打中」放在同一把尺子上——
 * 站定的 ETA 就是 `0 + 飞行拍`，跑到别处是 `路程拍 + 飞行拍`，谁小选谁。
 *
 * 候选集 = 目标周围环（轴向 1..radius / 侧向 1..radius−1 / 正面错开）
 *        + **玩家周围 localRadius 格**（让「就地能打」真正进入候选）。
 * 目标按 `delay = 到达拍数` 先走（`interceptTickAt` 的 delay 语义）⇒ ETA 是「我到位后开火」的真值。
 */
export function pickStanceEta(
  world: World,
  player: Tank,
  enemy: Tank,
  opts?: {
    /** 目标环候选上限（格，缺省 5）。 */
    radius?: number
    /** 玩家周围候选半径（格，缺省 4）。 */
    localRadius?: number
    /** 每格路程折算拍数（缺省按玩家速度算）。 */
    ticksPerCell?: number
    /** 命中面 tie-break 权重（缺省 0.5，只在 ETA 接近时起作用）。 */
    faceWeight?: number
    /** 当前站位（沿用它能打折 = 抑制「每拍换一格」的抖动）。 */
    keep?: Cell | null
    /** 沿用当前站位的折扣（拍，缺省 12）。 */
    keepBonus?: number
  },
): { cell: Cell | null; face: number; eta: number } {
  const radius = Math.max(1, opts?.radius ?? 5)
  const localRadius = Math.max(0, opts?.localRadius ?? 4)
  const speed = player.speed > 0 ? player.speed : 1
  const ticksPerCell = opts?.ticksPerCell ?? Math.max(4, CELL / speed)
  const faceWeight = opts?.faceWeight ?? 0.5
  const keep = opts?.keep ?? null
  const keepBonus = opts?.keepBonus ?? 12
  const FROZEN_PENALTY_TICKS = 6
  /** 「持续可打」一维的权重（拍）：1.0 的 sustain 折 40 拍，约等于 2.5 格路程。 */
  const SUSTAIN_WEIGHT = 40
  const pc = tankCell(player)
  const bv = player.bulletSpeed
  const ec = (enemy.x / CELL) | 0
  const er = (enemy.y / CELL) | 0
  const eDir = enemyFacing(enemy)
  const forward = DIR_VECTORS[eDir]
  const fx = forward.dx
  const fy = forward.dy
  const rx = -fy
  const ry = fx

  let bestCol = -1
  let bestRow = -1
  let bestFace = 0
  let bestEta = Infinity
  let bestScore = -Infinity
  const consider = (col: number, row: number): void => {
    if (col < 0 || col >= 25 || row < 0 || row >= 25) return
    if (!isPassable(world.tileMap, col, row, false)) return
    const arrive = (Math.abs(col - pc.col) + Math.abs(row - pc.row)) * ticksPerCell
    if (arrive > ETA_MAX_TICKS) return
    const cx = col * CELL + player.w / 2
    const cy = row * CELL + player.h / 2
    let bestT = -1
    let dirBest: Direction | null = null
    let pen = 0
    for (let i = 0; i < AIM_DIRS.length; i++) {
      const dir = AIM_DIRS[i]!
      if (baseInLine(world, player, dir)) continue
      // 目标先走 arrive 拍（我走过去的这段时间它也在动），再算「那一拍开火」的精确解。
      const live = interceptTickAt(world, cx, cy, bv, enemy, dir, false, arrive)
      // 远距横移目标常常「匀速解不存在、当面解存在」—— 人类就是朝它当前方向打
      // （`hunt1-g58-t854`：live=-1 / frozen=57.5，人类照样一枪命中）。冻结解加小惩罚。
      const frozen = live < 0 ? interceptTickAt(world, cx, cy, bv, enemy, dir, true, arrive) : -1
      const t = live >= 0 ? live : frozen >= 0 ? frozen + FROZEN_PENALTY_TICKS : -1
      if (t >= 0 && (bestT < 0 || t < bestT)) {
        bestT = t
        dirBest = dir
        pen = live < 0 ? FROZEN_PENALTY_TICKS : 0
      }
    }
    if (bestT < 0 || !dirBest) return
    void pen
    const eta = arrive + bestT
    const face = hitFaceScore(player, enemy, dirBest)
    // 「持续可打」：到位后未来 40 拍里，有多少个时点仍然存在命中解（每 8 拍取一个）。
    // 只有「第一发最早」会被目标的移动碾掉 —— 站位每拍重算 ⇒ 抖动 + 走不到实处
    // （2026-12-12 纯 ETA 版实测：hunt1 96.3%→83.7%、oscillation 16→76）。
    // 真正要的是「站这儿能持续输出多少」，所以把 sustain 与 arrive 放在一起权衡。
    let okSamples = 0
    for (let extra = 0; extra <= 40; extra += 8) {
      const d = arrive + extra
      let solved = false
      for (let i = 0; i < AIM_DIRS.length && !solved; i++) {
        const dir = AIM_DIRS[i]!
        if (baseInLine(world, player, dir)) continue
        if (interceptTickAt(world, cx, cy, bv, enemy, dir, false, d) >= 0) solved = true
        else if (interceptTickAt(world, cx, cy, bv, enemy, dir, true, d) >= 0) solved = true
      }
      if (solved) okSamples += 1
    }
    const sustain = okSamples / 6
    const keeps = !!keep && keep.col === col && keep.row === row
    const score =
      -arrive - eta * 0.2 + sustain * SUSTAIN_WEIGHT + face * faceWeight + (keeps ? keepBonus : 0)
    if (score > bestScore) {
      bestScore = score
      bestEta = eta
      bestFace = face
      bestCol = col
      bestRow = row
    }
  }

  // 目标周围环（与旧候选集同口径，但用 ETA 评分）
  for (let dist = 1; dist <= radius; dist++) {
    consider(ec - fx * dist, er - fy * dist)
    consider(ec + fx * dist, er + fy * dist)
    consider(ec - rx * dist, er - ry * dist)
    consider(ec + rx * dist, er + ry * dist)
    for (const offset of [-1, 1]) {
      consider(ec + fx * dist + rx * offset, er + fy * dist + ry * offset)
    }
  }
  // 玩家周围（「就地能打」必须进候选；旧评分永远选不到这类格）
  for (let dc = -localRadius; dc <= localRadius; dc++) {
    for (let dr = -localRadius; dr <= localRadius; dr++) {
      if (dc === 0 && dr === 0) continue
      consider(pc.col + dc, pc.row + dr)
    }
  }
  consider(pc.col, pc.row)

  if (bestCol < 0) return { cell: null, face: 0, eta: Infinity }
  return { cell: { col: bestCol, row: bestRow }, face: bestFace, eta: bestEta }
}

/** 候选站位评分：不可站/打不中 ⇒ -Infinity；否则 命中面*100 - 到玩家距离。 */
export function stanceScore(
  world: World,
  player: Tank,
  enemy: Tank,
  col: number,
  row: number,
  shotDir: Direction,
  face: number,
  pc: Cell,
  avoidThreat = false,
  faceScale = 100,
  distWeight = 1,
  /** 多目标火线覆盖加分（候选格能覆盖的其它威胁敌人，见 controller.coverAt）。 */
  coverBonus = 0,
  /**
   * 可走距离场（`walkDistField`；`null` = 旧行为按曼哈顿）。候选格不可达/超出 `walkCap`
   * 时加一个压倒性罚分，但**不是硬拒绝**：全部候选都不可达时仍能退回旧口径选一个。
   */
  walk: Int16Array | null = null,
  walkCap = 12,
  /** 「拦在敌人和基地之间」加分（0 = 关）：候选格离基地比敌人更近时加。 */
  baseBonus = 0,
  /** 安全过滤（见 `pickStance`）：true = 直接排除。 */
  avoid = false,
): number {
  if (avoid) return -Infinity
  if (col < 0 || col >= 25 || row < 0 || row >= 25) return -Infinity
  if (!isPassable(world.tileMap, col, row, false)) return -Infinity
  const t = interceptTickAt(
    world,
    col * CELL + CELL,
    row * CELL + CELL,
    player.bulletSpeed,
    enemy,
    shotDir,
  )
  if (t < 0) return -Infinity
  let dist = Math.abs(col - pc.col) + Math.abs(row - pc.row)
  let unreachable = false
  if (walk) {
    const wd = walk[row * 25 + col]!
    if (wd < 0 || wd > walkCap) unreachable = true
    else dist = wd
  }
  let score = face * faceScale - distWeight * dist + coverBonus
  // 「拦在敌人和基地之间」：候选格比敌人更靠近基地（同一张 2×2 足迹口径）。
  if (baseBonus > 0) {
    const dbCell = Math.abs(col + 1 - BASE_POS.col) + Math.abs(row + 1 - BASE_POS.row)
    const ecx = (enemy.x / CELL) | 0
    const ecy = (enemy.y / CELL) | 0
    const dbEnemy = Math.abs(ecx + 1 - BASE_POS.col) + Math.abs(ecy + 1 - BASE_POS.row)
    if (dbCell < dbEnemy) score += baseBonus
  }
  if (unreachable) score -= 10000
  // HUNT 站位避暴露（A/B）：候选格被敌方枪口射线覆盖就扣分。
  if (avoidThreat && inEnemyLane(world, { col, row }, THREAT_STEP_LANE_CELLS))
    score -= STANCE_THREAT_PENALTY
  return score
}

/** 供 controller 遍历四向拦截解时复用（顺序固定 up/down/left/right）。 */
export function aimDirs(): readonly Direction[] {
  return AIM_DIRS
}

/**
 * 可走距离场（4 邻域 BFS，`isPassable` 同口径：砖/钢/水/基地挡）—— 站位可达性用。
 *
 * 为什么不用曼哈顿：`pickStance` 的候选环绕着敌人，基地/环墙会把「曼哈顿 3 格」变成
 * 「实际 15 格绕行」。`hunt-g97/g171/g33` 的 exec 都在「曼哈顿近、实际要绕基地一圈」的
 * 站位上磨到基地被拆。返回 `-1` = 超出 `limit` 或不可达。
 */
export function walkDistField(tileMap: TileMap, from: Cell, limit: number): Int16Array {
  const n = 25
  const out = new Int16Array(n * n).fill(-1)
  if (from.col < 0 || from.col >= n || from.row < 0 || from.row >= n) return out
  const q: number[] = [from.row * n + from.col]
  out[q[0]!] = 0
  for (let head = 0; head < q.length; head++) {
    const idx = q[head]!
    const d = out[idx]!
    if (d >= limit) continue
    const c = idx % n
    const r = (idx / n) | 0
    for (let k = 0; k < AIM_DIRS.length; k++) {
      const v = DIR_VECTORS[AIM_DIRS[k]!]
      const nc = c + v.dx
      const nr = r + v.dy
      if (nc < 0 || nr < 0 || nc >= n || nr >= n) continue
      const ni = nr * n + nc
      if (out[ni] >= 0) continue
      if (!isPassable(tileMap, nc, nr, false)) continue
      out[ni] = d + 1
      q.push(ni)
    }
  }
  return out
}

/**
 * 是否存在任一朝向的直接射击解（当面必中或提前量皆可）。
 * 用于「被敌车贴身挡住」时判断：有解 ⇒ 不该盲目顶射当前朝向（hunt1-g111：
 * 正确解在上方，执行器却一直朝右空放 5 枪），应原地待命交给 `tryDirectFire`。
 */
export function hasShotSolution(world: World, player: Tank, target: Tank): boolean {
  const pcx = player.x + player.w / 2
  const pcy = player.y + player.h / 2
  for (const dir of AIM_DIRS) {
    if (baseInLine(world, player, dir)) continue
    const frozen = interceptTickAt(world, pcx, pcy, player.bulletSpeed, target, dir, true)
    const live = interceptTickAt(world, pcx, pcy, player.bulletSpeed, target, dir, false)
    if (frozen < 0 && live < 0) continue
    // g93：近距离（≤ TURN_MUZZLE_GATE_TICKS 拍）用转弯后炮口位置再算一遍
    // （真实出生点 = 车体前缘中心）；车体中心能中但炮口压钢/打不中 ⇒ 不是有效解。
    // 2100 局 A/B：全距离拦截门过宽（−41 胜），收紧为仅贴脸解。
    const cTick = frozen >= 0 && live >= 0 ? Math.min(frozen, live) : Math.max(frozen, live)
    if (cTick > TURN_MUZZLE_GATE_TICKS) return true
    const v = DIR_VECTORS[dir]
    const mx = pcx + v.dx * (player.w / 2)
    const my = pcy + v.dy * (player.h / 2)
    if (
      interceptTickAt(world, mx, my, player.bulletSpeed, target, dir, true) >= 0 ||
      interceptTickAt(world, mx, my, player.bulletSpeed, target, dir, false) >= 0
    )
      return true
  }
  return false
}
