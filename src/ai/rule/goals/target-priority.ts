/**
 * goals/target-priority.ts — 非冻结普通目标的唯一目标排序（plan §3.3，Q1 B / D2 A）。
 *
 * 单一 tier 总排序：base_now > defend > base_ahead(带门控) > south_lane > close > general。
 * 同 tier 按 score 降序（= 旧 threatScore 升序取负）、id 升序。nearLead 写入准入/打分后置提升。
 * 纯函数、只读 World；候选写入调用方传入的 `out` 数组（复用以避免长期分配）。
 */
import { BASE_POS, CELL } from '../../../constants'
import type { World } from '../../../game/World'
import type { Tank } from '../../../types'
import { cellShootsBase } from '../core/base-threat'
import {
  bottomRowLaneThreat,
  isHorizontalBaseColumnPasser,
  southLanePriorityThreat,
} from './defend-threat'
import { dBaseOf } from '../core/goal-geom'
import { centerCell, tankCell } from '../core/grid'
import { predictEnemyPath } from '../predict/predict'
import { laneAhead } from '../core/seal'
import { threatScore } from './goal-threat-score'
import { southDeepPriorityThreat } from './south-lane'

export type ThreatTier =
  'base_now' | 'defend' | 'base_ahead' | 'south_lane' | 'passer' | 'close' | 'general'

/** tier 从高到低（唯一顺序）。 */
export const THREAT_TIER_ORDER: readonly ThreatTier[] = [
  'base_now',
  'defend',
  'base_ahead',
  'south_lane',
  'passer',
  'close',
  'general',
]

export const THREAT_TIER_RANK: Readonly<Record<ThreatTier, number>> = {
  base_now: 6,
  defend: 5,
  base_ahead: 4,
  south_lane: 3,
  passer: 2,
  close: 1,
  general: 0,
}

export interface TargetCandidate {
  tank: Tank
  tier: ThreatTier
  /** 越大越优先（旧 threatScore 取负，可含残血折扣）。 */
  score: number
  /** 旧 `bestThreatensBase` 口径（lane base/ring、直射基地格、底行横向、南下直射）。 */
  threatensBase: boolean
  defend: boolean
  dBase: number
  dist: number
  id: number
  reasonCode: string
}

export interface TargetContext {
  defendIds?: ReadonlySet<number>
  defending?: boolean
  /** 基地附近有敌车（关闭 close 规则）。 */
  nearBase?: boolean
  closeRadius?: number
  closeBonus?: number
  huntRadius?: number
  /** 残血收口（缺省 0 = 关）。 */
  woundedTargetW?: number
  woundedOk?: boolean
  /** allHunt（终局/冰期）路径：包含出生闪烁期的敌车。 */
  includeSpawning?: boolean
  /** `base_ahead` 门控输入（缺省关；2100 跑台缺省关）。 */
  huntBaseAhead?: boolean
  baseAheadTicks?: number
  baseAheadCells?: number
  baseFlatFace?: number
  playerRow?: number
  /** `base_now` 层（缺省启用；allHunt/orderedEnemies 路径保持旧分层时不启用）。 */
  baseNow?: boolean
  /** nearLead 规则（缺省启用；测试可关）。 */
  nearLead?: boolean
  /**
   * nearLead 滞回（g24 0:34）：上一拍被 nearLead 夺回主目标的 trackId。
   * dBase 阈值（18）回落时不得立刻翻转回远目标，避免「先南再北再南」摇摆。
   * 仍需满足原有资格：存活、未在出生闪烁、比当前 top 更近基地、且
   * `southLanePriorityThreat` 或 d≤12。
   */
  nearLeadStickyId?: number
  /** loose 兜底（southUrgent，仅非 defending 准入）。 */
  southUrgent?: (t: Tank) => boolean
}

/** 当前即可直射基地 / 沿基地列裸奔。 */
export function baseShooterNow(world: World, t: Tank): boolean {
  const c = centerCell(t)
  return laneAhead(world, t) === 'base' || cellShootsBase(world, c.col, c.row)
}

/** 旧 `bestThreatensBase` 口径。 */
export function threatensBaseTank(world: World, t: Tank): boolean {
  const c = centerCell(t)
  return (
    laneAhead(world, t) === 'base' ||
    laneAhead(world, t) === 'ring' ||
    cellShootsBase(world, c.col, c.row) ||
    bottomRowLaneThreat(world.tileMap, t, world.frame) ||
    southLanePriorityThreat(world, t)
  )
}

/**
 * `base_ahead` 前瞻：敌车按当前速度走 `ticks` 拍，任一时刻站上直射基地的格且离基地 ≤ `cells`。
 */
export function isBaseAheadThreat(world: World, t: Tank, ticks = 30, cells = 12): boolean {
  if ((t.spawnTimer ?? 0) > 0) return false
  const bp = world.tileMap.getBasePos()
  const bc = bp ? (bp.x / CELL) | 0 : BASE_POS.col
  const br = bp ? (bp.y / CELL) | 0 : BASE_POS.row
  const ec = (t.x / CELL) | 0
  const er = (t.y / CELL) | 0
  if (Math.abs(ec - bc) + Math.abs(er - br) > cells) return false
  if (cellShootsBase(world, ec, er)) return true
  const path = predictEnemyPath(t, ticks, world)
  for (let k = 1; k < path.length; k++) {
    const p = path[k]!
    const pc = (p.x / CELL) | 0
    const pr = (p.y / CELL) | 0
    if (Math.abs(pc - bc) + Math.abs(pr - br) > cells) continue
    if (cellShootsBase(world, pc, pr)) return true
  }
  return false
}

function woundDiscount(t: Tank, player: Tank | null, on: boolean, w: number): number {
  if (!on || !player) return 0
  const hitsLeft = Math.ceil(t.hp / Math.max(1, player.damage))
  if (hitsLeft > 2) return 0
  return w * (hitsLeft <= 1 ? 2 : 1)
}

/**
 * 单一 tier 总排序。`out` 被清空并按优先级写入候选后排序（调用方复用数组）。
 * 返回写入数量。
 */
export function rankTargets(
  world: World,
  player: Tank | null,
  ctx: TargetContext,
  out: TargetCandidate[],
): number {
  out.length = 0
  const closeBonus = ctx.closeBonus ?? 6
  const closeRadius = ctx.closeRadius ?? 5
  const huntRadius = ctx.huntRadius ?? 40
  const woundedTargetW = Math.max(0, ctx.woundedTargetW ?? 0)
  const woundedOk = ctx.woundedOk === true
  const includeSpawning = ctx.includeSpawning === true
  const gateAhead =
    ctx.huntBaseAhead === true &&
    (ctx.baseFlatFace ?? 0) <= 0 &&
    (ctx.playerRow ?? (player ? tankCell(player).row : 24)) >= 18
  const defending = ctx.defending === true || (ctx.defendIds?.size ?? 0) > 0
  const pc = player ? centerCell(player) : null
  const tanks = world.allTanks
  for (let i = 0; i < tanks.length; i++) {
    const t = tanks[i]!
    if (!t.alive || t.allegiance !== 'enemy') continue
    const isDef = ctx.defendIds?.has(t.id) === true
    if (!isDef && !includeSpawning && (t.spawnTimer ?? 0) > 0) continue
    const dBase = dBaseOf(t)
    if (!isDef && dBase > huntRadius) continue
    const c = centerCell(t)
    const dist = pc ? Math.abs(c.col - pc.col) + Math.abs(c.row - pc.row) : 0
    // g100 0:27：基地列附近无障碍横穿的「路过车」不得压过南下转直击（south_lane），
    // 但也不该掉到 unrelated 的 close/general 之下 ⇒ 单独 passer 层（south_lane 之下、close 之上）。
    const deepSouth = player ? southDeepPriorityThreat(world, player, t) : false
    const passer = !deepSouth && isHorizontalBaseColumnPasser(world, t)
    let tier: ThreatTier
    if (passer) {
      tier = 'passer'
    } else if (ctx.baseNow !== false && baseShooterNow(world, t)) {
      tier = 'base_now'
    } else if (isDef) {
      tier = 'defend'
    } else if (gateAhead && isBaseAheadThreat(world, t, ctx.baseAheadTicks, ctx.baseAheadCells)) {
      tier = 'base_ahead'
    } else if (southLanePriorityThreat(world, t) || deepSouth) {
      tier = 'south_lane'
    } else if (!ctx.nearBase && pc && dist <= closeRadius) {
      tier = 'close'
    } else {
      tier = 'general'
    }
    const score = -(
      threatScore(world, t, player, closeBonus) -
      woundDiscount(t, player, woundedOk, woundedTargetW)
    )
    out.push({
      tank: t,
      tier,
      score,
      threatensBase: threatensBaseTank(world, t) || deepSouth,
      defend: isDef,
      dBase,
      dist,
      id: t.id,
      reasonCode: tier,
    })
  }
  out.sort((a, b) => {
    const dt = THREAT_TIER_RANK[b.tier] - THREAT_TIER_RANK[a.tier]
    if (dt !== 0) return dt
    // close 层保留旧「最近优先」语义（近距离目标先清眼前）；其余层按 score。
    if (a.tier === 'close' && b.tier === 'close') {
      return a.dist - b.dist || a.id - b.id
    }
    return b.score - a.score || a.id - b.id
  })
  // R1：south_lane 不让位给「旧口径 pre-south 最佳本身威胁基地」的目标。
  // 旧选取：先取 close（最近）否则 bestThreat（全局最小 threatScore）；若它 threatensBase
  // 则 south 覆盖被阻断。这里在排序后按旧口径找出 preBest 并在需要时提前。
  if (ctx.baseNow !== false && out.length > 0 && out[0]!.tier === 'south_lane') {
    const pc2 = player ? centerCell(player) : null
    let preTank: Tank | null = null
    let preDist = Infinity
    if (!ctx.nearBase && pc2) {
      for (let i = 0; i < world.allTanks.length; i++) {
        const t = world.allTanks[i]!
        if (!t.alive || t.allegiance !== 'enemy' || (t.spawnTimer ?? 0) > 0) continue
        if (dBaseOf(t) > huntRadius) continue
        const c = centerCell(t)
        const d = Math.abs(c.col - pc2.col) + Math.abs(c.row - pc2.row)
        if (d <= closeRadius && d < preDist) {
          preDist = d
          preTank = t
        }
      }
    }
    if (!preTank) {
      let preScore = Infinity
      for (let i = 0; i < world.allTanks.length; i++) {
        const t = world.allTanks[i]!
        if (!t.alive || t.allegiance !== 'enemy' || (t.spawnTimer ?? 0) > 0) continue
        if (dBaseOf(t) > huntRadius) continue
        const sc = threatScore(world, t, player, closeBonus)
        if (sc < preScore) {
          preScore = sc
          preTank = t
        }
      }
    }
    if (preTank && threatensBaseTank(world, preTank)) {
      for (let i = 0; i < out.length; i++) {
        if (out[i]!.tank.id === preTank.id) {
          if (i > 0) {
            const [pre] = out.splice(i, 1)
            out.unshift(pre!)
          }
          break
        }
      }
    }
  }
  // southUrgent loose 兜底（R1）：仅非 defending、无 south_lane 候选、且当前最佳不威胁基地时。
  if (!defending && ctx.southUrgent && out.length > 0) {
    const top = out[0]!
    const hasSouth = out.some((c) => c.tier === 'south_lane')
    if (!hasSouth && !top.threatensBase) {
      let looseTank: Tank | null = null
      let looseScore = Infinity
      for (let i = 0; i < world.allTanks.length; i++) {
        const t = world.allTanks[i]!
        if (!t.alive || t.allegiance !== 'enemy' || (t.spawnTimer ?? 0) > 0) continue
        if (!ctx.southUrgent(t)) continue
        const sc = threatScore(world, t, player, closeBonus)
        if (sc < looseScore) {
          looseScore = sc
          looseTank = t
        }
      }
      if (looseTank) {
        for (let i = 0; i < out.length; i++) {
          if (out[i]!.tank.id === looseTank.id) {
            if (i > 0) {
              const [loose] = out.splice(i, 1)
              out.unshift(loose!)
            }
            break
          }
        }
      }
    }
  }
  // nearLead（R1 完整规格）：defending + lowBase + dBase(best)>=18 + !bestThreatensBase 时，
  // 更接近基地的合格活敌夺回主目标（优先于其它 tier）。
  // 滞回（g24 0:34）：`nearLeadStickyId` 是上一拍被夺回的目标 —— 远目标 dBase 从 18 以上
  // 回落到 17 时旧逻辑立刻翻回远目标（玩家先南后北再南摇摆），这里让它保持第一。
  if (ctx.nearLead !== false && out.length > 0) {
    const top = out[0]!
    const lowBase = world.baseHp > 0 && world.baseHp <= 70 && world.baseHp < world.baseMaxHp
    let stickyTank: Tank | null = null
    if (ctx.nearLeadStickyId !== undefined) {
      for (let i = 0; i < world.allTanks.length; i++) {
        const t = world.allTanks[i]!
        if (t.id !== ctx.nearLeadStickyId) continue
        if (!t.alive || t.allegiance !== 'enemy' || (t.spawnTimer ?? 0) > 0) break
        const d = dBaseOf(t)
        if (d >= top.dBase) break
        if (!southLanePriorityThreat(world, t) && d > 12) break
        stickyTank = t
        break
      }
    }
    if (defending && lowBase && !top.threatensBase && (top.dBase >= 18 || stickyTank !== null)) {
      const bestD = top.dBase
      let nearTank: Tank | null = stickyTank
      let nearScore = stickyTank ? threatScore(world, stickyTank, player, closeBonus) : Infinity
      if (stickyTank === null) {
        for (let i = 0; i < world.allTanks.length; i++) {
          const t = world.allTanks[i]!
          if (!t.alive || t.allegiance !== 'enemy' || (t.spawnTimer ?? 0) > 0) continue
          const d = dBaseOf(t)
          if (d >= bestD) continue
          if (!southLanePriorityThreat(world, t) && d > 12) continue
          const sc = threatScore(world, t, player, closeBonus)
          if (sc < nearScore) {
            nearScore = sc
            nearTank = t
          }
        }
      }
      if (nearTank) {
        for (let i = 0; i < out.length; i++) {
          if (out[i]!.tank.id === nearTank.id) {
            if (i > 0) {
              const [near] = out.splice(i, 1)
              out.unshift(near!)
            }
            break
          }
        }
      }
    }
  }
  return out.length
}
