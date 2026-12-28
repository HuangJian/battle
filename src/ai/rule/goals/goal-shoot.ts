/**
 * goal-shoot.ts — SHOOT 目标（「站定狙击」与「狙击位」）的目标价值/入场规则。
 *
 * 站位选择器已迁入 `goals/shoot-stance.ts`（plan P4）；本文件保留重导出，旧 import 不变。
 * 纯函数、只读 `World`、零 RNG。所有数值 A/B 记录见 `DECISIONS.md §2026-12-12-auto-goal`。
 */
import { BASE_POS, DIR_VECTORS } from '../../../constants'
import type { World } from '../../../game/World'
import type { Tank } from '../../../types'
import { cellShootsBase } from '../core/base-threat'
import { centerCell, isShielded } from '../core/grid'
import { dBaseOf } from '../core/goal-geom'
import { laneAhead } from '../core/seal'
import { laneCoverCountOnBox, singleNonPowerLaneCoverTank } from '../predict/threat'
import { fireRateNotSlower, shootBaseFlags, shootTickAt } from '../predict/stance-eval'

export { shootTickAt } from '../predict/stance-eval'
export * from './shoot-stance'

/**
 * **基地受威胁压力**（`shootPressureMax` 的判据）：不再用「还剩几辆车」这种代理变量，
 * 直接量「基地现在有多危险」——只看会威胁基地的车：
 *
 *   · `dBase ≤ band` 才计分，权重随距离线性衰减（1 at 1 格 → 1/band at band 格）；
 *   · **已经架到基地射界**（`cellShootsBase` / `laneAhead==='base'`）×3 —— 这一辆随时能拆家；
 *   · 其余车按「朝基地走」×1.5 / 「背离基地」×0.4 区分意图。
 *
 * 用户口径（2026-12-13）：SHOOT 是「基地无威胁、安全位置上的远程狙击」；该不该开段要看
 * 基地压力，不是看剩余敌人数（20 辆时也可能没人压家，3 辆时也可能一辆已经在基地射界）。
 * 纯函数、只读 World、零 RNG。
 */
export function basePressure(world: World, tanks: readonly Tank[], band = 16): number {
  const b = Math.max(1, band)
  let score = 0
  for (let i = 0; i < tanks.length; i++) {
    const t = tanks[i]!
    // 出生闪烁期同样计入基地压力：出生位已能直射基地的车落地就是威胁（与 DEFEND 同口径）。
    if (!t.alive || t.allegiance !== 'enemy') continue
    const d = dBaseOf(t)
    if (d < 1 || d > b) continue
    let w = (b - d + 1) / b
    const c = centerCell(t)
    if (cellShootsBase(world, c.col, c.row) || laneAhead(world, t) === 'base') {
      w *= 3
    } else {
      const v = DIR_VECTORS[t.dir]
      const toward = v.dx * (BASE_POS.col - c.col) + v.dy * (BASE_POS.row - c.row)
      w *= toward > 0 ? 1.5 : 0.4
    }
    score += w
  }
  return score
}

/**
 * SHOOT「近乎同时进入火线」的窗口（拍）：比最早那一辆晚 ≤ 该值的候选算同时，
 * 改按价值选；更晚的不抢（先到先打）。
 */
const SHOOT_TIE_TICKS = 12

/** 玩家当前所在格（25×25 顶点）。 */
export function pcCell(player: Tank): number {
  const c = centerCell(player)
  return c.row * 25 + c.col
}

/** SHOOT 目标价值（用户口径，越小越优先）：0 最可能威胁基地 · 1 能掉落道具 · 2 残血 · 3 其它。 */
export function shootValue(world: World, t: Tank): number {
  const c = centerCell(t)
  if (cellShootsBase(world, c.col, c.row) || laneAhead(world, t) === 'base' || dBaseOf(t) <= 8)
    return 0
  if (t.bonus) return 1
  if (t.hp <= 150) return 2
  return 3
}

/**
 * 对枪有优势吗（用户 2026-12-12 口径）：`power` 车不打、目标炮口压着玩家不打、
 * 两个以上炮口对着玩家不打——这三种情况站定就是挨打，应该切 HUNT。
 */
export function duelAdvantage(
  world: World,
  player: Tank,
  t: Tank,
  _tanks: readonly Tank[],
): boolean {
  // 护盾期（用户口径 2026-12-17）：子弹打不穿盾，不需要躲敌人火线 —— 可以站定交换伤害。
  if (isShielded(player)) return true
  // 对枪优势判据是开火频率而非 kind/damage（用户口径 2026-12-28）：目标开火更快则交换必亏。
  if (!fireRateNotSlower(player, t)) return false
  const muzzles = laneCoverCountOnBox(world, player.x, player.y, player.w, player.h)
  if (muzzles === 0) return true
  // 规则 4：仅允许「压着我的正是当前目标、且它非 power」这一种单炮口对枪；
  // 别的车压着我（或 ≥2 门炮口）仍不算优势（旧 A/B 放开全部单炮口掉胜率）。
  if (muzzles > 1) return false
  const covering = singleNonPowerLaneCoverTank(world, player)
  return covering === t
}

/**
 * SHOOT 目标（`shootMode='enemy'` 臂）：**第一个进入火线的敌人**，多个近乎同时进入时按价值选
 * （基地威胁 > 道具 > 残血 > 其它）。无距离限制、零 RNG、只读；没有可打的车 ⇒ null（退回 HUNT）。
 */
export function pickShootTarget(world: World, player: Tank, tanks: readonly Tank[]): Tank | null {
  // ① 最早能打中的那一拍（= 第一个进入火线）。候选与命中拍记录下来，
  // ② 窗口内复用（duelAdvantage / shootTickAt 都是同拍纯查询，不重复算）。
  const candTanks: Tank[] = []
  const candTicks: number[] = []
  let first = -1
  const baseFlags = shootBaseFlags(world, player)
  const shielded = isShielded(player)
  let muzzles = -1
  let covering: Tank | null = null
  for (let i = 0; i < tanks.length; i++) {
    const t = tanks[i]!
    if (!t.alive || t.allegiance !== 'enemy' || (t.spawnTimer ?? 0) > 0) continue
    // duelAdvantage 的炮口覆盖只 зависит от player ⇒ 每候选只算一次。
    let adv: boolean
    if (shielded) adv = true
    else if (!fireRateNotSlower(player, t)) adv = false
    else {
      if (muzzles < 0) {
        muzzles = laneCoverCountOnBox(world, player.x, player.y, player.w, player.h)
        covering = muzzles === 1 ? singleNonPowerLaneCoverTank(world, player) : null
      }
      adv = muzzles === 0 || (muzzles === 1 && covering === t)
    }
    if (!adv) continue
    const tick = shootTickAt(world, player, t, baseFlags)
    if (tick < 0) continue
    candTanks.push(t)
    candTicks.push(tick)
    if (first < 0 || tick < first) first = tick
  }
  if (first < 0) return null
  // ② 窗口内（近乎同时）按价值选；同价值先到先打，再平局取小 id。
  let pick: Tank | null = null
  let pickVal = 99
  let pickTick = Infinity
  for (let i = 0; i < candTanks.length; i++) {
    const t = candTanks[i]!
    const tick = candTicks[i]!
    if (tick > first + SHOOT_TIE_TICKS) continue
    const val = shootValue(world, t)
    if (
      val < pickVal ||
      (val === pickVal &&
        (tick < pickTick || (tick === pickTick && pick !== null && t.id < pick.id)))
    ) {
      pick = t
      pickVal = val
      pickTick = tick
    }
  }
  return pick
}

/**
 * 火线上有没有「不值得站定对枪」的车（power / 炮口压着玩家 / ≥2 炮口对着玩家）。
 * 有 ⇒ 不站定：换安全狙击位，或切 HUNT（用户口径）。
 */
export function duelBlocked(world: World, player: Tank, tanks: readonly Tank[]): boolean {
  const baseFlags = shootBaseFlags(world, player)
  const shielded = isShielded(player)
  let muzzles = -1
  let covering: Tank | null = null
  for (let i = 0; i < tanks.length; i++) {
    const t = tanks[i]!
    if (!t.alive || t.allegiance !== 'enemy' || (t.spawnTimer ?? 0) > 0) continue
    if (shootTickAt(world, player, t, baseFlags) < 0) continue
    let adv: boolean
    if (shielded) adv = true
    else if (!fireRateNotSlower(player, t)) adv = false
    else {
      if (muzzles < 0) {
        muzzles = laneCoverCountOnBox(world, player.x, player.y, player.w, player.h)
        covering = muzzles === 1 ? singleNonPowerLaneCoverTank(world, player) : null
      }
      adv = muzzles === 0 || (muzzles === 1 && covering === t)
    }
    if (!adv) return true
  }
  return false
}

/** 火线上（现在就能命中）有没有任意敌车——不看对枪优势。 */
export function anyInLine(world: World, player: Tank, tanks: readonly Tank[]): boolean {
  for (let i = 0; i < tanks.length; i++) {
    const t = tanks[i]!
    if (!t.alive || t.allegiance !== 'enemy' || (t.spawnTimer ?? 0) > 0) continue
    if (shootTickAt(world, player, t) >= 0) return true
  }
  return false
}

/**
 * 场上存活敌车是否「大多数聚集在上半区」（中心格 row ≤ 12 占 `minFrac` 以上）：
 * 用于启用「北向长火线狙击位」加分（用户 2026-12-21）。纯读、零 RNG。
 */
export function enemiesMostlyUpperHalf(tanks: readonly Tank[], minFrac = 0.6): boolean {
  let alive = 0
  let upper = 0
  for (let i = 0; i < tanks.length; i++) {
    const t = tanks[i]!
    if (!t.alive || t.allegiance !== 'enemy') continue
    alive += 1
    if (centerCell(t).row <= 12) upper += 1
  }
  return alive > 0 && upper / alive >= minFrac
}
