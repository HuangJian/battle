import { type Direction } from '../../../constants'
import { ROUTE_TICKS_PER_CELL } from '../contracts/tuning'
import { TICK_MS } from '../../../constants'
import { POWERUP_TIMEOUT_MS } from '../../../constants'
import { GOAL_PICKUP } from '../contracts/types'
import { duelAdvantage } from '../goals/goal-shoot'
import { DIR_VECTORS } from '../../../utils/direction'
import { shootClassAt } from '../predict/lead'
import { muzzleOf } from '../predict/lead'
import { baseOrRingInLine } from '../core/grid'
import { defendCell } from '../goals/goal-defend'
import { tankCell } from '../core/grid'
import { walkDistField } from '../core/distance-field'
import { BASE_POS } from '../../../constants'
import { bottomRowLaneThreat } from '../predict/south-strike'
import { centerCell } from '../core/grid'
import { laneAhead } from '../core/seal'
import type { Tank } from '../../../types'
import type { GoalController } from './controller'
/**
 * 超道具（F5 天降神兵 / F6 狂暴宣泄）。
 *
 * 口径（用户 2026-12-16）：
 *   · GUARD：有敌人**正在基地另一边直射基地/环墙**，且玩家来不及回防到位（走到守位 > 8 格）
 *     时按 F5；已有守卫存活时不叠（叠加会多刷 2 个敌人）。
 *   · FRENZY：玩家某个朝向的火线上有 **≥2 个敌人，且这些敌人全都在直击基地/环墙** 时按 F6；
 *     残血且该方向无对枪优势时，只有 1 个能**直击基地**（仅打环墙不算）且开火频率不低于玩家的敌人也放。
 *     狂暴宣泄只能沿当前朝向喷，所以先转向、面向后下一拍再按；**绝不朝自家基地/环墙开火**（连发会穿过后面的挡路车）。
 */
export function updateSuperItems(ctl: GoalController, player: Tank): void {
  ctl.pressGuard = false
  ctl.pressFrenzy = false
  const w = ctl.world
  const baseShooter = (e: Tank): boolean => {
    const lane = laneAhead(w, e)
    if (lane === 'base' || lane === 'ring') return true
    const c = centerCell(e)
    if (ctl.cellShootsBase(c.col, c.row)) return true
    return bottomRowLaneThreat(w.tileMap, e, w.frame)
  }
  /** 能直击基地（仅打环墙不算）：格心任一方向直通基地，或当前弹道直达基地。 */
  const baseHitter = (e: Tank): boolean => {
    if (laneAhead(w, e) === 'base') return true
    const c = centerCell(e)
    return ctl.cellShootsBase(c.col, c.row)
  }
  if (w.guardStock > 0) {
    let allyAlive = false
    for (let i = 0; i < w.allies.length; i++) {
      const a = w.allies[i]!
      if (a.alive && !a.isDecoy) {
        allyAlive = true
        break
      }
    }
    if (!allyAlive) {
      const pcc = centerCell(player)
      const sideOf = (col: number): number =>
        col < BASE_POS.col ? -1 : col > BASE_POS.col + 1 ? 1 : 0
      const pSide = sideOf(pcc.col)
      const walk = walkDistField(w.tileMap, tankCell(player), 24)
      for (let i = 0; i < w.allTanks.length; i++) {
        const e = w.allTanks[i]!
        if (!e.alive || e.allegiance !== 'enemy' || e.spawnTimer > 0) continue
        if (!baseShooter(e)) continue
        const ecc = centerCell(e)
        const eSide = sideOf(ecc.col)
        if (pSide === 0 || eSide === 0 || pSide === eSide) continue
        const dc = defendCell(w, e)
        // walkDistField 是 25×25 顶点格场（行步长 25），不能用 GRID(26) 当步长。
        const d =
          dc && dc.col >= 0 && dc.row >= 0 && dc.col < 25 && dc.row < 25
            ? walk[dc.row * 25 + dc.col]!
            : -1
        if (d < 0 || d > 8) {
          ctl.pressGuard = true
          break
        }
      }
    }
  }
  if (w.frenzyStock > 0 && (player.frenzyTimer ?? 0) <= 0 && player.spawnTimer <= 0) {
    const dirs: Direction[] = ['up', 'down', 'left', 'right']
    let chosen: Direction | null = null
    for (const dir of dirs) {
      // 先判自己这一枪会不会打到自家基地/环墙（连发子弹会穿过被击杀的挡路车）——会打就绝不放。
      if (baseOrRingInLine(w, player, dir)) continue
      const m = muzzleOf(player, dir)
      if (shootClassAt(w, m.x, m.y, dir, player) !== 'shoot') continue
      const v = DIR_VECTORS[dir]
      const bx = m.x + 2
      const by = m.y + 2
      const onLine: Tank[] = []
      for (let i = 0; i < w.allTanks.length; i++) {
        const e = w.allTanks[i]!
        if (!e.alive || e.allegiance !== 'enemy' || e.spawnTimer > 0) continue
        const ex = e.x + e.w / 2
        const ey = e.y + e.h / 2
        if ((ex - bx) * v.dx + (ey - by) * v.dy <= 0) continue
        if (v.dx !== 0) {
          if (!(e.y < m.y + 4 && e.y + e.h > m.y)) continue
        } else {
          if (!(e.x < m.x + 4 && e.x + e.w > m.x)) continue
        }
        onLine.push(e)
      }
      const lowHp = player.maxHp > 0 && player.hp <= player.maxHp * 0.5
      if (onLine.length === 1) {
        // 残血单敌例外：仅打环墙/打不到基地的车不算；开火频率低于玩家（玩家有对枪优势）也不算。
        if (!lowHp) continue
        const e = onLine[0]!
        if (!baseShooter(e) || !baseHitter(e)) continue
        if (duelAdvantage(w, player, e, w.allTanks)) continue
        if (e.fireCooldown > player.fireCooldown) continue
      } else {
        if (onLine.length < 2) continue
        let baseCount = 0
        for (let i = 0; i < onLine.length; i++) if (baseShooter(onLine[i]!)) baseCount++
        if (baseCount !== onLine.length) continue
      }
      chosen = dir
      break
    }
    if (chosen) {
      if (player.dir === chosen) {
        ctl.setDraftMoveDir(null)
        ctl.moveSrc = 'super'
        ctl.pressFrenzy = true
      } else {
        ctl.setDraftMoveDir(chosen)
        ctl.moveSrc = 'super'
      }
    }
  }
}

export function wasItemPressed(ctl: GoalController, kind?: 'guard' | 'frenzy' | 'rewind'): boolean {
  if (kind === 'guard') return ctl.pressGuard
  if (kind === 'frenzy') return ctl.pressFrenzy
  return false
}

/**
 * 道具余量（拍）= 剩余寿命 − 沿现有路线开过去的预计耗时。
 * `+Infinity` = 拿不到（非 PICKUP / 目标格附近没有存活道具）⇒ 不放宽也不催。
 */
export function itemSlackTicks(ctl: GoalController): number {
  const g = ctl.goals[ctl.goalIdx]
  if (!g || g.type !== GOAL_PICKUP) return Number.POSITIVE_INFINITY
  const c = ctl.goalCell
  if (!c) return Number.POSITIVE_INFINITY
  // 道具像素位置不一定落在目标格正中心（可能偏半格），按**最近的存活道具**认，容差 2 格。
  let bestDist = Number.POSITIVE_INFINITY
  let lifeMs = 0
  for (let i = 0; i < ctl.world.powerUps.length; i++) {
    const pu = ctl.world.powerUps[i]!
    if (!pu.alive) continue
    const pc = tankCell(pu as unknown as Tank)
    const d = Math.abs(pc.col - c.col) + Math.abs(pc.row - c.row)
    if (d < bestDist) {
      bestDist = d
      lifeMs = pu.lifeTimer
    }
  }
  if (bestDist > 2) return Number.POSITIVE_INFINITY
  const lifeTicks = Math.max(0, (POWERUP_TIMEOUT_MS - lifeMs) / TICK_MS)
  return lifeTicks - ctl.path.length * ROUTE_TICKS_PER_CELL
}
