/**
 * bullet-intercept.ts — 「玩家被在飞敌弹命中前的横向切出 / 开枪对消」纯几何（2026-12-19，g62 录像）。
 *
 * 用户口径（2026-12-19，g62 0:09）：西边 power 敌车向 player 开火，player 先转向东再转向南仍被命中。
 *   · 炮弹距离 player 很近时应**计算横向切出是否来得及**；
 *   · **来不及逃离**时应**尝试开火对消**（与 `base-intercept.ts` 的「直射基地弹」同口径：
 *     两个 6px 弹丸在同一弹带对向飞行 ⇒ 引擎 `bulletHitsBullet` 对消）。
 *
 * 只读 World、零 RNG、不做决策：`survival`/`exec` 用它生成「转向对消开火」。
 * 与 `planBaseIntercept` 的分工：本模块只看**会命中玩家车身**的在飞弹；直击基地的弹仍归 base-intercept。
 */
import { BULLET, CELL, DIR_VECTORS, GRID, type Direction } from '../../../constants'
import type { Bullet, Tank } from '../../../types'
import type { World } from '../../../game/World'
import { OPPOSITE } from '../contracts/tuning'
import { isBaseBoundBullet } from './base-intercept'
import { pixelMoveBlocked } from './grid'
import { shotSpawnAtX, shotSpawnAtY } from './shot-model'
import { turnWillCommit } from '../../../utils/turn-gate'

/** 命中框半宽（player 半宽 + 弹半宽）：两盒中心距低于它就会重叠。 */
export const PLAYER_HIT_HALF = 16 + BULLET / 2
/** 只处理这么近（拍）的在飞弹：更远的弹由 evade/走位提前处理。 */
export const PLAYER_INTERCEPT_MAX_TICK = 30

export interface PlayerInterceptPlan {
  /** 本次要拦截的在飞敌弹。 */
  bullet: Bullet
  /** 玩家应朝向（来袭弹方向的反向），与弹对向飞行才能对撞。 */
  faceDir: Direction
  /** 原地不动时这发弹第几拍命中玩家（>=1）。 */
  hitTick: number
  /** 现在朝 `faceDir` 开火，第几拍可与来袭弹相撞（>=1）；无法相撞为 0。 */
  fireTick: number
  /** 横向切出是否来得及（任一垂直侧可走且能在命中前清空命中框）。 */
  escape: boolean
}

/** 沿弹道推进，子弹第几拍与静止的玩家盒重叠；不会命中返回 0。 */
function bulletHitsPlayerTick(world: World, player: Tank, b: Bullet, horizon: number): number {
  const v = DIR_VECTORS[b.dir]
  const bs = b.speed > 0.1 ? b.speed : 1
  let bx = b.x
  let by = b.y
  for (let t = 1; t <= horizon; t++) {
    bx += v.dx * bs
    by += v.dy * bs
    const c = Math.floor(bx / CELL)
    const r = Math.floor(by / CELL)
    if (c < 0 || r < 0 || c >= GRID || r >= GRID) return 0
    const tile = world.tileMap.get(c, r)
    if (tile === 'brick' || tile === 'steel' || tile === 'base') return 0
    if (
      bx < player.x + player.w &&
      bx + BULLET > player.x &&
      by < player.y + player.h &&
      by + BULLET > player.y
    ) {
      return t
    }
  }
  return 0
}

/** 横向切出可行性：命中拍前能把车身挪出弹带，且这一侧本拍真能走。 */
function lateralEscapeFeasible(world: World, player: Tank, b: Bullet, hitTick: number): boolean {
  const v = DIR_VECTORS[b.dir]
  const vertical = v.dx === 0
  const off = vertical
    ? player.x + player.w / 2 - (b.x + BULLET / 2)
    : player.y + player.h / 2 - (b.y + BULLET / 2)
  const need = PLAYER_HIT_HALF - Math.abs(off)
  if (need <= 0) return true
  const speed = player.speed > 0.1 ? player.speed : 1
  const ticks = Math.ceil(need / speed)
  if (ticks >= hitTick) return false
  const sides: readonly Direction[] = vertical
    ? (['left', 'right'] as const)
    : (['up', 'down'] as const)
  for (let i = 0; i < sides.length; i++) {
    const d = sides[i]!
    if (!turnWillCommit(world, player, d)) continue
    if (pixelMoveBlocked(world, player, d, Math.max(2, speed))) continue
    return true
  }
  return false
}

/** 现在朝 `faceDir` 开火，子弹会不会与来袭弹落在同一横带（对消的前提）。 */
function shotBandOverlapsBullet(player: Tank, b: Bullet, faceDir: Direction): boolean {
  // 玩家弹出生点相对车身的偏移 = w/2 - BULLET/2（引擎 tryFire 同口径）。
  const OFF = player.w / 2 - BULLET / 2
  const verticalShot = faceDir === 'up' || faceDir === 'down'
  const incomingVertical = b.dir === 'up' || b.dir === 'down'
  if (verticalShot !== incomingVertical) return false
  if (verticalShot) {
    const myX = player.x + OFF
    return Math.abs(myX - b.x) < BULLET
  }
  const myY = player.y + OFF
  return Math.abs(myY - b.y) < BULLET
}

/**
 * 找最紧急的「会命中玩家」的在飞敌弹，并判断能否开枪对消。
 * 无候选 / 横向切出来得及（交给 evade 层处理）⇒ 返回 null。
 */
export function planPlayerBulletIntercept(world: World, player: Tank): PlayerInterceptPlan | null {
  if (world.state !== 'playing' || !player.alive) return null
  const bullets = world.bullets
  if (bullets.length === 0) return null
  const pCx = player.x + player.w / 2
  const pCy = player.y + player.h / 2
  let best: Bullet | null = null
  let bestHit = Infinity
  for (let i = 0; i < bullets.length; i++) {
    const b = bullets[i]!
    if (!b.alive || b.isPlayer || b.allegiance !== 'enemy') continue
    // 直击基地的弹由 base-intercept 统一接管（含车身硬扛口径），这里不抢。
    if (isBaseBoundBullet(world, b)) continue
    const v = DIR_VECTORS[b.dir]
    const bCx = b.x + BULLET / 2
    const bCy = b.y + BULLET / 2
    // 只关心还在玩家前方、朝玩家飞的弹。
    const fwd = v.dx === 0 ? (pCy - bCy) * v.dy : (pCx - bCx) * v.dx
    if (fwd <= 0) continue
    const hit = bulletHitsPlayerTick(world, player, b, PLAYER_INTERCEPT_MAX_TICK)
    if (hit <= 0) continue
    if (hit < bestHit) {
      bestHit = hit
      best = b
    }
  }
  if (!best) return null
  const faceDir = OPPOSITE[best.dir]
  const escape = lateralEscapeFeasible(world, player, best, bestHit)
  if (escape) return null
  // 对消几何：只有与来袭弹同横带时才可能相撞；否则先挪出命中框更划算（不该在这里开枪）。
  let fireTick = 0
  if (shotBandOverlapsBullet(player, best, faceDir)) {
    const mySpeed = player.bulletSpeed > 0.1 ? player.bulletSpeed : 4
    const sx = shotSpawnAtX(player.x, player.w, faceDir)
    const sy = shotSpawnAtY(player.y, player.h, faceDir)
    const v = DIR_VECTORS[faceDir]
    const dist =
      v.dx !== 0
        ? Math.abs(best.x + BULLET / 2 - (sx + BULLET / 2))
        : Math.abs(best.y + BULLET / 2 - (sy + BULLET / 2))
    const closing = mySpeed + (best.speed > 0.1 ? best.speed : 1)
    const t = Math.ceil(dist / closing)
    if (t >= 1 && t < bestHit) fireTick = t
  }
  return { bullet: best, faceDir, hitTick: bestHit, fireTick, escape: false }
}
