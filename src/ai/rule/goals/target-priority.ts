/**
 * goals/target-priority.ts — 非冻结普通目标的唯一目标排序（plan §3.3，Q1 B / D2 A）。
 *
 * 单一 tier 总排序：base_now > defend > base_ahead(带门控) > south_lane > close > general。
 * 同 tier 按 score 降序（= 旧 threatScore 升序取负）、id 升序。nearLead 写入准入/打分后置提升。
 * 纯函数、只读 World；候选写入调用方传入的 `out` 数组（复用以避免长期分配）。
 */
import { BASE_POS, CELL, GRID } from '../../../constants'
import type { World } from '../../../game/World'
import type { Tank } from '../../../types'
import { cellShootsBase } from '../core/base-threat'
import { isHorizontalBaseColumnPasser, isNearRetreatingBaseEnemy } from './defend-threat'
import { dBaseOf } from '../core/goal-geom'
import { centerCell, centerCol, centerRow, tankCell } from '../core/grid'
import { walkDistField } from '../core/distance-field'
import { predictEnemyPath } from '../predict/predict'
import { laneAhead } from '../core/seal'
import { threatScore } from './goal-threat-score'
import {
  southBrickBreachStrike,
  southDeepPriorityThreat,
  southRowsToBottom,
  southStrikeThreat,
} from './south-strike'
import { bottomRowLaneThreat, southLanePriorityThreat } from '../predict/south-strike'
import { midLaneWeakThreat } from './mid-lane'

/** 中路弱威胁只在玩家就在基地/中路带（t1968 形态）时参与优先级，避免全局抬权抢目标。 */
function weakMidPriority(world: World, player: Tank | null, t: Tank): boolean {
  if (!midLaneWeakThreat(world, t)) return false
  if (!player || !player.alive) return false
  const pc = centerCol(player)
  const pr = centerRow(player)
  return pc >= BASE_POS.col - 2 && pc <= BASE_POS.col + 3 && pr >= 10 && pr <= 20
}

/** 南下直击车进 south_lane tier 的最低中心行（与 SOUTH_LANE_MIN_ROW 同口径：刚进下半区/
 *  还在顶部的车不抢主目标；#688 的 row9 走廊边车会把主 HUNT 从基地旁拉走）。 */
export const SOUTH_STRIKE_MIN_ROW = 9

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
  /** 上一份主 HUNT 目标 id：多辆 southStrikeThreat 就近处理的滞回锚（2026-12-27 hard-s20 t2774）。 */
  prevHuntId?: number
}

/** 当前即可直射基地 / 沿基地列裸奔。 */
export function baseShooterNow(world: World, t: Tank): boolean {
  return laneAhead(world, t) === 'base' || cellShootsBase(world, centerCol(t), centerRow(t))
}

/**
 * 当前正直接威胁基地的敌车（2026-12-27 hard-s28 l3 t29 多车同时直击基地就近接管口径）：
 *   · 当前炮口弹道直击基地（`laneAhead==='base'`）；
 *   · 或贴脸（底行 `centerRow >= GRID - 2`、`dBaseOf <= 2`）且所站格可直射基地
 *     （`cellShootsBase`，即使此刻朝向未对正，一步转向即可开火）。
 * 不把远处仅「站在可直射格上但背向/远离基地」的底行横车算作同时直击（否则会过早抽走守位）。
 */
export function directBaseStriker(world: World, t: Tank): boolean {
  return (
    laneAhead(world, t) === 'base' ||
    (centerRow(t) >= GRID - 2 &&
      dBaseOf(t) <= 2 &&
      cellShootsBase(world, centerCol(t), centerRow(t)))
  )
}

/** 旧 `bestThreatensBase` 口径。 */
export function threatensBaseTank(world: World, t: Tank): boolean {
  const lane = laneAhead(world, t)
  return (
    lane === 'base' ||
    lane === 'ring' ||
    cellShootsBase(world, centerCol(t), centerRow(t)) ||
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
  const pcCol = player ? centerCol(player) : -1
  const pcRow = player ? centerRow(player) : -1
  const pcNull = !player
  const tanks = world.tanks
  for (let i = 0; i < tanks.length; i++) {
    const t = tanks[i]!
    if (!t.alive || t.allegiance !== 'enemy') continue
    const isDef = ctx.defendIds?.has(t.id) === true
    if (!isDef && !includeSpawning && (t.spawnTimer ?? 0) > 0) continue
    const dBase = dBaseOf(t)
    if (!isDef && dBase > huntRadius) continue
    const tc = centerCol(t)
    const tr = centerRow(t)
    const dist = pcNull ? 0 : Math.abs(tc - pcCol) + Math.abs(tr - pcRow)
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
    } else if (
      southLanePriorityThreat(world, t) ||
      (southStrikeThreat(world, t) && tr >= SOUTH_STRIKE_MIN_ROW) ||
      deepSouth ||
      weakMidPriority(world, player, t)
    ) {
      // 用户口径 2026-12-22（hard-s19 0:28）：southStrikeThreat 的 HUNT 优先级高于
      // 其它非 defend 目标。`southStrikeThreat` 是 `southLanePriorityThreat` 的超集
      // （含走廊 ±5/±6 与底行横射位），把中心行 ≥ `SOUTH_STRIKE_MIN_ROW` 的南下直击车
      // 也纳入 south_lane tier，压过 passer / close / general；北端（row < 9）刚出生/还在
      // 顶部的车不抢主目标（#688：row4 的车把主 HUNT 从基地旁拉到地图顶端；#785：row8 的
      // 车在 DEFEND 期抢走主 HUNT 导致守家失位），
      // defend / base_now / base_ahead 仍在 south_lane 之上。
      tier = 'south_lane'
    } else if (!ctx.nearBase && !pcNull && dist <= closeRadius) {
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
    let preTank: Tank | null = null
    let preDist = Infinity
    if (!ctx.nearBase && !pcNull) {
      for (let i = 0; i < tanks.length; i++) {
        const t = tanks[i]!
        if (!t.alive || t.allegiance !== 'enemy' || (t.spawnTimer ?? 0) > 0) continue
        if (dBaseOf(t) > huntRadius) continue
        const d = Math.abs(centerCol(t) - pcCol) + Math.abs(centerRow(t) - pcRow)
        if (d <= closeRadius && d < preDist) {
          preDist = d
          preTank = t
        }
      }
    }
    if (!preTank) {
      let preScore = Infinity
      for (let i = 0; i < tanks.length; i++) {
        const t = tanks[i]!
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
      for (let i = 0; i < tanks.length; i++) {
        const t = tanks[i]!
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
      for (let i = 0; i < tanks.length; i++) {
        const t = tanks[i]!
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
        for (let i = 0; i < tanks.length; i++) {
          const t = tanks[i]!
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
  // 用户口径 2026-12-22（hard-s34 0:43）：defend 目标 HUNT 优先级远大于上半区游荡敌车。
  // R1 / nearLead 等排序后特例不得把上半区非 defend 游荡车顶到 defend 目标之前。
  if (out.length > 1 && out[0]!.tier !== 'defend' && out[0]!.tier !== 'base_now') {
    const top = out[0]!
    const topRow = centerCell(top.tank).row
    if (!top.threatensBase && topRow < Math.ceil(GRID / 2)) {
      for (let i = 1; i < out.length; i++) {
        if (out[i]!.tier === 'defend' || out[i]!.defend) {
          const [def] = out.splice(i, 1)
          out.unshift(def!)
          break
        }
      }
    }
  }
  // 用户口径 2026-12-25（hard-s28）：defend 目标优先级高于 southStrikeThreat；
  // R1/nearLead/southmost 等特例不得把非 defend 的南下车顶到真 defend 目标之前。
  if (
    out.length > 1 &&
    out[0]!.tier !== 'defend' &&
    out[0]!.tier !== 'base_now' &&
    !out[0]!.defend &&
    southStrikeThreat(world, out[0]!.tank)
  ) {
    for (let i = 1; i < out.length; i++) {
      // 真 defend 目标（威胁基地，或仍在出生闪烁、已被 defendThreats 计入 DEFEND 队列）
      // 不得被非 defend 南下车压住；g165 夹具里的非威胁横向路过 defend 不算
      // （其意图是「多辆南下车最南端优先」，不能反过来让路过车压过最南端 ST）。
      const cand = out[i]!
      if (cand.tier === 'defend' && (cand.threatensBase || (cand.tank.spawnTimer ?? 0) > 0)) {
        const [def] = out.splice(i, 1)
        out.unshift(def!)
        break
      }
    }
  }
  // 用户口径 2026-12-27（hard-s28 l3 t29）：多辆敌车**同时直击基地**（`directBaseStriker`：
  // 当前炮口直击基地，或贴脸 ≤2 格且所站格可直射基地）⇒ 就近处理：按玩家实际步行距离
  // （walkDistField，基地位于玩家与远侧目标之间时绕行代价计入）选最近的直击车当主目标，
  // 而不是只看离基地距离 / 威胁分。仅在 ≥2 辆同时直击基地时触发；步行距离相等或不可达时
  // 保持既有威胁分顺序（确定性）。`baseNow:false`（终局 allHunt）不改。
  if (player && ctx.baseNow !== false && out.length > 1) {
    let strikers = 0
    for (let i = 0; i < out.length; i++) {
      if (directBaseStriker(world, out[i]!.tank)) strikers += 1
    }
    if (strikers >= 2) {
      const pc = tankCell(player)
      const walk = walkDistField(world.tileMap, pc, 24)
      let bestIdx = -1
      let bestWalk = Infinity
      for (let i = 0; i < out.length; i++) {
        const t = out[i]!.tank
        if (!directBaseStriker(world, t)) continue
        const tc = tankCell(t)
        const d = walk[tc.row * 25 + tc.col]!
        if (d >= 0 && d < bestWalk) {
          bestWalk = d
          bestIdx = i
        }
      }
      if (bestIdx > 0) {
        const [near] = out.splice(bestIdx, 1)
        out.unshift(near!)
      }
    }
  }
  // 用户口径 2026-12-27（hard-s20 t2774）：多辆 southStrikeThreat 同时在场 ⇒ 就近处理，
  // 按玩家实际步行距离（walkDistField）选最近的一辆，不再按最南端/威胁分偏袒远端车。
  // 以上一份主 HUNT 目标（prevHuntId）作滞回：仍在场且步行距离比最近车多 ≤2 格就保持，
  // 避免敌车在 DEFEND/south_lane 层切换或玩家移动时来回振荡浪费时间。
  // 仅在 >=2 辆有效（south_lane/defend 层）ST 时生效；base_now 与真切 defend
  // （含非 ST 如贴家非南下目标）保持原优先级（滞回锚有效时 t2824 例外）。
  if (player && ctx.baseNow !== false && out.length > 1 && out[0]!.tier !== 'base_now') {
    let stCount = 0
    let matureStCount = 0
    let minRows = 999
    let hasBreacher = false
    for (let i = 0; i < out.length; i++) {
      const c = out[i]!
      const weak = weakMidPriority(world, player, c.tank)
      if (
        (southStrikeThreat(world, c.tank) || weak) &&
        (c.tier === 'south_lane' || c.tier === 'defend')
      ) {
        stCount += 1
        if (southBrickBreachStrike(world, c.tank)) hasBreacher = true
        const rows = southRowsToBottom(c.tank)
        if (rows < minRows) minRows = rows
        // 北端刚出生/仍在顶部的 ST（中心行 < SOUTH_STRIKE_MIN_ROW）与 tier 入口同门：
        // 不参与「就近」竞争，避免 row1-6 的新 ST 抢走已逼近底行的 ST 主目标
        // （2026-12-28 hard-s34 t25：player 刚进下半区即被 #149/#22 抢走 #13）。
        // 中路弱威胁（无钢 ≤2 砖 + 纵向车）按用户口径与 ST 相当，不受此门限制。
        if (c.tier === 'defend' || weak || centerRow(c.tank) >= SOUTH_STRIKE_MIN_ROW)
          matureStCount += 1
      }
    }
    if (stCount >= 2 && matureStCount >= 1) {
      const pc = tankCell(player)
      // 玩家还在上半区（远离基地）：优先最贴近底行的紧迫带（距最靠底的车 ≤2 行），
      // 避免为了就近去追 row11 的侧翼 ST 而放走 row20 已快到底行的 ST（id1717 回归）；
      // 玩家已在下半区/基地一侧（本录像 t2774）：纯按步行距离就近。
      const playerUpperHalf = centerCell(player).row < Math.ceil(GRID / 2)
      const walk = walkDistField(world.tileMap, pc, 24)
      const distWalk = (t: Tank): number => {
        const tc = tankCell(t)
        const w = walk[tc.row * 25 + tc.col]!
        if (w >= 0) return w
        return Math.abs(tc.col - pc.col) + Math.abs(tc.row - pc.row)
      }
      let bestIdx = -1
      let bestWalk = Infinity
      let bestRows = 999
      let bestIsWeak = false
      let stickyIdx = -1
      let stickyWalk = Infinity
      for (let i = 0; i < out.length; i++) {
        const c = out[i]!
        const isSt = southStrikeThreat(world, c.tank)
        const isWeak = weakMidPriority(world, player, c.tank)
        if (!(isSt || isWeak) || (c.tier !== 'south_lane' && c.tier !== 'defend')) continue
        if (hasBreacher && isSt && !southBrickBreachStrike(world, c.tank)) continue
        if (c.tier !== 'defend' && centerRow(c.tank) < SOUTH_STRIKE_MIN_ROW && !isWeak) continue
        const rows = southRowsToBottom(c.tank)
        if (playerUpperHalf && rows > minRows + 2 && !isWeak) continue
        // 中路弱威胁按直线“就近”参与（t1968 #6 曼哈顿 12 < #269 17；
        // 若走 distWalk 会被中路上方砖墙绕路权重压回，仍让远侧 ST 坐第一）。
        const d = isWeak ? c.dist : distWalk(c.tank)
        if (ctx.prevHuntId !== undefined && c.tank.id === ctx.prevHuntId) {
          stickyIdx = i
          stickyWalk = d
        }
        if (
          d < bestWalk ||
          (d === bestWalk &&
            (rows < bestRows || (rows === bestRows && c.tank.id < out[bestIdx]!.tank.id)))
        ) {
          bestWalk = d
          bestRows = rows
          bestIdx = i
          bestIsWeak = isWeak
        }
      }
      const stickyKeep = stickyIdx >= 0 && stickyWalk <= bestWalk + 2
      if (stickyKeep) bestIdx = stickyIdx
      // 跨过真切 defend 队首只在滞回锚仍有效时发生（t2824 不切回东侧）；无滞回锚时
      // 保留既有「真 defend 优先于南下车」契约（hard-s28；含非 ST 的
      // 真 defend：上面的 s28 护栏刚把它提到队首，这里不得又被多车就近换掉）。
      // 中路弱威胁与 ST 相当且更近（t1968）时允许越过 defend 队首就近处理。
      const topTrueDefend =
        out[0]!.tier === 'defend' && (out[0]!.threatensBase || (out[0]!.tank.spawnTimer ?? 0) > 0)
      if (bestIdx > 0 && (!topTrueDefend || stickyKeep || bestIsWeak)) {
        const [near] = out.splice(bestIdx, 1)
        out.unshift(near!)
      }
    }
  }
  // 用户口径 2026-12-27（hard-s20 t2249）：southStrikeThreat 应中断上半区 HUNT（含
  // defend 标记但位于上半区的目标，如 row 7 的 #290）。队首是上半区非 ST 目标时，
  // 把最高的有效 ST 候选提为第一；队首已是 south_lane 南下车（如 row11 将南下）不抢。
  if (
    player &&
    ctx.baseNow !== false &&
    out.length > 1 &&
    out[0]!.tier !== 'base_now' &&
    // 队首已是 south_lane 的南下车（即使此刻未满足 instant ST）不抢：旧排序在先杀它，
    // 强制换另一辆 ST 反而放过这辆将南下的车（id1717 回归）。真正的上半区 defend/close/general 才中断。
    out[0]!.tier !== 'south_lane' &&
    !southStrikeThreat(world, out[0]!.tank) &&
    !weakMidPriority(world, player, out[0]!.tank) &&
    centerCell(out[0]!.tank).row < Math.ceil(GRID / 2) - 1
  ) {
    for (let i = 1; i < out.length; i++) {
      const c = out[i]!
      if (southStrikeThreat(world, c.tank) && (c.tier === 'south_lane' || c.tier === 'defend')) {
        const [st] = out.splice(i, 1)
        out.unshift(st!)
        break
      }
    }
  }
  // 用户口径 2026-12-27（hard-s24 t1252 问题3）：基地下半带近身向北撤离的车不应被更远目标抢换
  // 而左右摇摆/并行北追；仅在普通 HUNT（close/general）且非 defend 队首时，选步行更近的近身撤离车。
  // 不抢 base_now / defend / south_lane / passer 等更高优先级，避免放走真正逼近基地的敌车。
  if (
    player &&
    ctx.baseNow !== false &&
    out.length > 1 &&
    (out[0]!.tier === 'close' || out[0]!.tier === 'general') &&
    !out[0]!.defend
  ) {
    let anyRet = false
    for (let i = 0; i < out.length; i++) {
      if (isNearRetreatingBaseEnemy(out[i]!.tank, player)) {
        anyRet = true
        break
      }
    }
    if (anyRet) {
      const pc = tankCell(player)
      const walk = walkDistField(world.tileMap, pc, 24)
      const wt = out[0]!.tank
      const wtc = tankCell(wt)
      const topWalk = walk[wtc.row * 25 + wtc.col]!
      let bestIdx = -1
      let bestWalk = Infinity
      for (let i = 0; i < out.length; i++) {
        if (!isNearRetreatingBaseEnemy(out[i]!.tank, player)) continue
        const tc = tankCell(out[i]!.tank)
        const d = walk[tc.row * 25 + tc.col]!
        if (d >= 0 && d < bestWalk) {
          bestWalk = d
          bestIdx = i
        }
      }
      if (bestIdx > 0 && bestWalk >= 0 && (topWalk < 0 || bestWalk < topWalk)) {
        const [near] = out.splice(bestIdx, 1)
        out.unshift(near!)
      }
    }
  }
  return out.length
}
